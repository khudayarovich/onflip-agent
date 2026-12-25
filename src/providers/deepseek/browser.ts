import * as fs from "node:fs";
import * as path from "node:path";
import { chromium, BrowserContext, Page } from "playwright";
import { logger } from "../../log";
import { assertNotCoolingDown, paceNewChat, paceSend, parseRetryAfter, sleepUnlessAborted, statedWaitSeconds, type FailureCode } from "../../chatgpt/backoff";
import { pickSignInBrowser } from "../../chatgpt/browser-client";
import { EXTRACT_REPLY as EXTRACT_REPLY_SCRIPT, toMarkdown } from "./extract";
import {
  DEEPSEEK_CHAT_URL,
  TOKEN_KEY,
  USER_KEY,
  deepseekProfileDir,
  isSignedIn,
} from "./session";
import { mkdirPrivate } from "../../config";
import { releaseProfileLock } from "../profile-lock";
import { answerStillOpen, linesSince, mayReadNotice, noticeLines, pageLines } from "../page-news";

/**
 * The browser OnFlip drives DeepSeek with.
 *
 * A persistent context on DeepSeek's own profile — the same directory a real
 * Chrome signed in to. That split is the whole design: the sign-in happens in
 * an ordinary browser with no automation attached, and only afterwards does
 * Playwright open the profile it left behind.
 *
 * It is not a workaround, it is the arrangement that works. Google refuses
 * OAuth from a browser it can tell is embedded or driven, and no amount of
 * fingerprint work changed that — measured, four separate ways. A real Chrome
 * signing in is simply a real Chrome. ChatGPT's driver has always worked this
 * way, which is why signing in there never had the problem the embedded panel
 * did.
 *
 * `pickSignInBrowser` is borrowed from the ChatGPT driver deliberately rather
 * than copied: finding Chrome or Edge on a machine has nothing to do with
 * which service is being driven. It belongs in a shared place, and will move
 * there once there is a second caller to prove the shape.
 */

/**
 * A DeepSeek failure that knows what it is.
 *
 * The classifier reads a failure's code when it has one and falls back to
 * reading its English sentence when it does not. Nothing in this driver set
 * a code, so every DeepSeek failure was classified by its prose - and the
 * prose hedged. "The page may have signed out, or the send did not land"
 * matched the fatal test for "signed out", so the turn died without a
 * single retry: not a retry that failed, a retry that never happened. Four
 * turns in one week's logs, all of them the common case the hedge names
 * second.
 *
 * That is the third outbreak of one disease, and backoff.ts documents the
 * first two in its own comments: advice text ending in "rate-limited" read
 * back as a throttle, and advice text ending in "run `onflip login`" read
 * back as fatal. A sentence written for a person should not be parsed by a
 * machine. This is how the driver stops asking it to be.
 */
class DeepSeekError extends Error {
  constructor(
    message: string,
    readonly code?: FailureCode
  ) {
    super(message);
    this.name = "DeepSeekError";
  }
}

/**
 * Open the chat, turning a lost race into something retryable.
 *
 * Playwright says a navigation cancelled by another navigation was
 * "interrupted", and the classifier's fatal test matches that word because
 * it exists to honour a user pressing stop. A page racing itself is the
 * opposite of a user deciding to stop - it is exactly the transient that
 * one more attempt fixes.
 */
async function gotoChat(page: Page): Promise<void> {
  try {
    await page.goto(DEEPSEEK_CHAT_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (/interrupted by another navigation/i.test(message)) {
      throw new DeepSeekError(
        `Loading the DeepSeek chat was interrupted by another navigation. Retrying. (${message})`,
        "send-not-landed"
      );
    }
    throw e;
  }
}

/** Where an assistant reply lives; user messages have no markdown node. */
const ASSISTANT_SELECTOR = ".ds-markdown.ds-assistant-message-main-content";

/**
 * DeepSeek talking, rather than the model answering.
 *
 * "Server busy, please try again later." sat on the page, in English, for
 * the whole ninety seconds OnFlip spent waiting for a reply that was never
 * coming — and then the turn failed with a sentence about the send not
 * landing. It had landed. The conversation was created, the question was
 * in it, and the service had already said why there would be no answer.
 *
 * The same channel carries the rest of it: a rate limit, a verification
 * page, a login wall. None of them are replies, and all of them are
 * readable in a second rather than a minute and a half.
 *
 * Chinese as well as English, because the UI ships in both and an account
 * set to Chinese gets the Chinese wording.
 */
const SERVICE_MESSAGES: { pattern: RegExp; code: FailureCode; retryable: boolean }[] = [
  // Overloaded rather than refusing us: worth another attempt, but not
  // worth ninety seconds of silence first.
  {
    pattern: /server (is )?busy|系统繁忙|服务器繁忙|сервер занят|сервер перегружен/i,
    code: "service-error",
    retryable: true,
  },
  // A challenge is for a person to clear. Sending again makes it worse.
  // Both "you are" and "you're": the live page's words are "Please verify
  // you're human to continue.", and the first version knew only the other.
  {
    pattern: /one more step before you proceed|verify (?:that )?you(?:['’]| a)re (?:a )?human|checking your browser|just a moment|проверка браузера|подтвердите, что вы (?:не робот|человек)|минуточку/i,
    code: "human-check",
    retryable: false,
  },
  {
    pattern: /rate limit|too many requests|请求过于频繁|слишком много запросов|превышен лимит/i,
    code: "throttled",
    retryable: false,
  },
];

/**
 * The service's own words in a page's text, or null when it is just a page.
 *
 * Pure, so the patterns can be held against real wording without a browser.
 */
export function matchServiceMessage(body: string): { text: string; code: FailureCode } | null {
  if (!body) return null;
  // Only lines shaped like a notice: a model's reasoning that mentions a
  // rate limit is a long sentence, and DeepSeek's own notices are short.
  const lines = noticeLines(body);
  for (const rule of SERVICE_MESSAGES) {
    const line = lines.find((l) => rule.pattern.test(l));
    if (line) return { text: line, code: rule.code };
  }
  return null;
}

/**
 * How long one call into the page may take.
 *
 * A page call has no deadline of its own, and the reply loop awaits one on
 * every poll: a wedged renderer stopped the loop at that await, the turn
 * deadline is only tested at the top of it, and the turn waited for ever
 * with nothing in the log after the last heartbeat. Qwen's driver measured
 * and fixed exactly this; this one had the same loop without the fix.
 * Healthy calls take milliseconds, so crossing this means something is
 * wrong rather than slow. Overridable so a test can watch it fire.
 */
function pageCallMs(): number {
  return Number(process.env.ONFLIP_PAGE_CALL_MS) || 20_000;
}

function withTimeout<T>(work: Promise<T>, what: string, ms = pageCallMs()): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    work.finally(() => clearTimeout(timer)),
    new Promise<T>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new DeepSeekError(
              `DeepSeek's page stopped answering while ${what} (${Math.round(ms / 1000)}s).`,
              "send-not-landed"
            )
          ),
        ms
      );
    }),
  ]);
}

/** The page's visible text, or "" when it cannot be read. */
async function bodyText(page: Page): Promise<string> {
  return (await withTimeout(
    page.evaluate("(document.body && document.body.innerText) || \"\""),
    "reading the page"
  ).catch(() => "")) as string;
}

/**
 * The failure a service message stands for. A limit that names its own
 * length sets the cooldown to it, in the words the classifier reads a wait
 * from — Qwen's "wait 4 hours" was otherwise a five-minute default.
 */
function serviceError(said: { text: string; code: FailureCode }): DeepSeekError {
  if (said.code === "human-check") return humanCheckError();
  const wait = said.code === "throttled" ? statedWaitSeconds(said.text) : null;
  return new DeepSeekError(`DeepSeek says: ${said.text}${wait ? ` (retry-after ${wait})` : ""}`, said.code);
}

/**
 * The service's own words about this send, when the page is showing some.
 *
 * Only lines that appeared since `before` and are not part of what was
 * sent: see `linesSince`.
 */
async function serviceMessage(
  page: Page,
  before: ReadonlySet<string>,
  sent: string
): Promise<{ text: string; code: FailureCode } | null> {
  return matchServiceMessage(linesSince(await bodyText(page), before, sent));
}
/** Send, and — while an answer is being written — stop. The same control. */
const STOP_BUTTON = ".ds-button--primary";

let context: BrowserContext | null = null;

/** The channel to drive with, preferring a real Chrome over the bundled build. */
function executable(): string | undefined {
  const pick = pickSignInBrowser();
  if (pick && pick.channel !== "chromium" && fs.existsSync(pick.executable)) return pick.executable;
  return undefined;
}

export interface OpenOptions {
  /** Show the window. Off by default; the agent's work is not a spectacle. */
  headed?: boolean;
}

/**
 * The launch in progress, which every caller that arrives meanwhile shares.
 *
 * `context` is only set once a launch has finished, so two callers at once —
 * the start-up sign-in check and the first message, or a wake after the
 * browser was parked — each launched a browser on the same profile. On a Mac
 * that is worse than a wasted launch: `releaseProfileLock` closes whatever
 * browser holds the profile, which was the other caller's, half a second old.
 */
let launching: Promise<BrowserContext> | null = null;

export function openBrowser(opts: OpenOptions = {}): Promise<BrowserContext> {
  if (context) return Promise.resolve(context);
  if (!launching) {
    launching = launchBrowser(opts).finally(() => {
      launching = null;
    });
  }
  return launching;
}

async function launchBrowser(opts: OpenOptions): Promise<BrowserContext> {
  const dir = deepseekProfileDir();
  mkdirPrivate(dir);
  // Chromium allows one process per profile directory and refuses the
  // second outright. On a Mac the sign-in browser is still alive after
  // its window closes, so without this the read that follows a sign-in
  // fails with "Failed to create a ProcessSingleton" - reported as "could
  // not check the session" to somebody who had just signed in.
  await releaseProfileLock(dir, (message, data) => logger.info("deepseek", message, data));
  logger.info("deepseek", "opening the browser", { profile: dir, headed: Boolean(opts.headed) });
  context = await chromium.launchPersistentContext(dir, {
    executablePath: executable(),
    headless: !opts.headed,
    viewport: null,
    args: ["--no-first-run", "--no-default-browser-check"],
    // Shorter than the 90-second default, because failing here is normal and
    // recoverable: the first launch on a profile a real Chrome has just
    // created loses its pipe when Chrome relaunches itself, and the caller
    // retries. Measured — two attempts at the default spent three minutes
    // before answering, which is why signing in on a new machine reported no
    // session and worked on the next start.
    timeout: 30_000,
  });
  const opened = context;
  watchAnswers(opened);
  opened.on("close", () => {
    // Only for the browser this handler belongs to: a replacement may
    // already be open by the time an old one finishes closing.
    if (context !== opened && context !== null) return;
    context = null;
    forgetConversation();
  });
  return context;
}

/**
 * The request an answer arrives on, which stays open while DeepSeek writes.
 *
 * DeepSeek's page offers nothing semantic that changes while it writes — the
 * send and stop controls are one hashed-class element — so the end of an
 * answer was "the text stopped changing for 2.1 seconds": a pause longer
 * than that ended the turn early, and the next message would be typed into a
 * page still writing. The answer's own request says plainly when the answer
 * is over, and measured on the live page it also says it sooner — the
 * stream closed at 4.7s and the text rule took until 7.1s.
 *
 * (The ninety-second lost sends seen on the same runs were a different
 * thing: DeepSeek's unannounced rate. See `rateWaitMs`.)
 */
export const ANSWER_REQUEST = /\/api\/v\d+\/chat\/completion(?:\?|$)/;

/** Answer requests the page has open right now, and when the last one began. */
let answersOpen = 0;
let answerStartedAt = 0;
/** Answer requests seen since launch: proof the watcher sees them at all. */
let answersSeen = 0;
let lastApiFailure: { at: number; error: DeepSeekError } | null = null;

/** The refusal of a message sent at `sentAt` or later, if there has been one. */
export function answerFailureSince(sentAt: number): Error | null {
  return lastApiFailure && lastApiFailure.at >= sentAt ? lastApiFailure.error : null;
}

function humanCheckError(): DeepSeekError {
  return new DeepSeekError(
    "DeepSeek wants to check that you're human before it answers. Only you can do that, so OnFlip has stopped sending. " +
      "Choose “Open the service” in OnFlip, send any short message in the window that opens, pass the check there and close the window. Then send your message here again.",
    "human-check"
  );
}

/**
 * The refusal in an answer that came back 200, or null when it is no refusal.
 *
 * DeepSeek answers this request with an event stream, or with its ordinary
 * JSON envelope when it will not answer at all, and the status is 200 both
 * ways. Measured live in December 2026: `{"code":40303,"msg":
 * "CHALLENGE_REQUIRED","data":{"provider":"hcaptcha",…}}` half a second after
 * the send. Only statuses of 400 and up were being read, so OnFlip waited
 * ninety seconds for a reply, called the send lost and sent it again, into a
 * check that counts sends. The envelope carries two codes, its own and the
 * operation's (`biz_code`), and either one being non-zero is a refusal.
 */
export function answerRefusal(body: string): DeepSeekError | null {
  let envelope: { code?: unknown; msg?: unknown; data?: { biz_code?: unknown; biz_msg?: unknown } | null } | null;
  try {
    envelope = JSON.parse(body);
  } catch {
    return null;
  }
  if (!envelope || typeof envelope !== "object") return null;
  const failed = (code: unknown) => typeof code === "number" && code !== 0;
  const operation = envelope.data && typeof envelope.data === "object" ? envelope.data : null;
  const outer = failed(envelope.code);
  if (!outer && !failed(operation?.biz_code)) return null;
  const code = outer ? envelope.code : operation?.biz_code;
  const said = String((outer ? envelope.msg : operation?.biz_msg) || "no reason given").slice(0, 200);
  if (/challenge|captcha/i.test(said)) return humanCheckError();
  if (/invalid token|missing token|authorization failed/i.test(said)) {
    return new DeepSeekError(`DeepSeek did not accept the session (${said}). Sign in again.`, "signed-out");
  }
  if (/rate.?limit|too (?:many|fast|frequent)|frequently/i.test(said)) {
    const wait = statedWaitSeconds(said);
    return new DeepSeekError(`DeepSeek is limiting how fast messages go out (${said}).${wait ? ` retry-after: ${wait}` : ""}`, "throttled");
  }
  return new DeepSeekError(`DeepSeek refused the message: ${said} (code ${code}).`, "service-error");
}

export function answerHttpFailure(status: number, body: string, retryAfter?: string): DeepSeekError {
  const code: FailureCode = status === 429 ? "throttled" : status === 401 ? "signed-out" :
    status === 403 ? "refused" : status >= 500 ? "service-error" : "invalid-request";
  const wait = parseRetryAfter(retryAfter) ?? statedWaitSeconds(body);
  return new DeepSeekError(`DeepSeek refused the answer request (HTTP ${status}).` +
    (wait !== null ? ` retry-after: ${wait}` : "") +
    (status === 401 ? " Sign in again from the account menu." : ""), code);
}

export function watchAnswers(ctx: Pick<BrowserContext, "on">): void {
  answersOpen = 0;
  lastApiFailure = null;
  const ended = (url: string, how: string, detail?: string) => {
    if (!ANSWER_REQUEST.test(url)) return;
    answersOpen = Math.max(0, answersOpen - 1);
    logger.info("deepseek", "answer request ended", {
      how,
      ms: Date.now() - answerStartedAt,
      ...(detail ? { detail } : {}),
    });
  };
  ctx.on("request", (req) => {
    if (!ANSWER_REQUEST.test(req.url())) return;
    answersOpen += 1;
    lastApiFailure = null;
    answersSeen += 1;
    answerStartedAt = Date.now();
    logger.info("deepseek", "answer request started", { open: answersOpen });
  });
  ctx.on("response", (res) => {
    // The proof-of-work challenge the page fetches before every answer: when
    // an answer never starts, whether this happened is the first question.
    if (/\/api\/v\d+\/chat\/create_pow_challenge/.test(res.url())) {
      logger.info("deepseek", "proof-of-work challenge", { status: res.status() });
      return;
    }
    if (!ANSWER_REQUEST.test(res.url())) return;
    if (res.status() < 400) {
      // The one refusal that arrives as a success: see `answerRefusal`. A
      // stream is left alone, since reading its body would wait for its end.
      if (/event-stream/i.test(res.headers()["content-type"] ?? "")) return;
      const at = Date.now();
      void res
        .text()
        .then((body) => {
          const error = answerRefusal(body);
          if (!error) return;
          lastApiFailure = { at, error };
          logger.warn("deepseek", "DeepSeek refused the message in a successful response", {
            code: error.code,
            body: body.slice(0, 80),
          });
        })
        .catch(() => {});
      return;
    }
    logger.warn("deepseek", "the answer request was refused", { status: res.status() });
    const at = Date.now();
    // Status and headers already prove the refusal. A body that never
    // finishes must not hide a 429 until the whole reply budget expires.
    const retryAfter = res.headers()["retry-after"];
    const failure = { at, error: answerHttpFailure(res.status(), "", retryAfter) };
    lastApiFailure = failure;
    void res.text().catch(() => "").then((body) => {
      if (lastApiFailure === failure) failure.error = answerHttpFailure(res.status(), body, retryAfter);
    });
  });
  ctx.on("requestfinished", (req) => ended(req.url(), "finished"));
  ctx.on("requestfailed", (req) => ended(req.url(), "failed", req.failure()?.errorText));
}

/**
 * DeepSeek's own rate, kept by OnFlip rather than discovered by losing a
 * message to it.
 *
 * Measured on the chess-game runs: exactly ten answers between every lost
 * send, six times in a row, and across 132 sends the rule "at most ten in
 * the last 55-60 seconds" predicted all but two of them. The eleventh message
 * in a minute is taken by the page — its bubble appears, the composer
 * empties — and simply never answered; OnFlip used to wait ninety seconds
 * before resending it, and a fast tool loop reached the eleventh every forty
 * seconds. Nine in sixty-five seconds keeps a margin on both numbers, and
 * costs a few seconds on a fast streak where the drop cost ninety.
 */
export const DEEPSEEK_SENDS_PER_WINDOW = 9;
export const DEEPSEEK_WINDOW_MS = 65_000;

/** How long a send must wait to stay inside DeepSeek's rate, given when the others went. */
export function rateWaitMs(
  sends: readonly number[],
  now = Date.now(),
  limit = DEEPSEEK_SENDS_PER_WINDOW,
  windowMs = DEEPSEEK_WINDOW_MS
): number {
  const inWindow = sends.filter((at) => now - at < windowMs).sort((a, b) => a - b);
  if (inWindow.length < limit) return 0;
  // The send that has to age out of the window before this one fits.
  return inWindow[inWindow.length - limit] + windowMs - now;
}

/**
 * Wait until a send fits DeepSeek's rate, then count it.
 *
 * A stopped turn ends here rather than being counted: `paceSend` before it
 * returns quietly on an aborted signal, and a send that will never happen
 * must not use up a place in the window.
 */
export async function keepToRate(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new DeepSeekError("interrupted", "interrupted");
  await paceSend(signal, { limit: DEEPSEEK_SENDS_PER_WINDOW, windowMs: DEEPSEEK_WINDOW_MS });
  if (signal?.aborted) throw new DeepSeekError("interrupted", "interrupted");
}

/**
 * Was this send's answer request never made?
 *
 * Eight times across two chess-game runs DeepSeek took a message — the
 * composer emptied — and never started an answer; ninety seconds later it
 * was reported as not landed, and the resend was answered in three. That was
 * the rate `keepToRate` now stays under, but a limit OnFlip has only
 * inferred can move, so this stays as the backstop: the answer request is
 * the page's own first step, and its absence long after the send says the
 * answer is not coming. Only trusted once this browser has seen an answer
 * request at all: a watcher that sees none would otherwise fail every send.
 */
export function answerNeverStarted(
  seen: number,
  startedAt: number,
  sentAt: number,
  now = Date.now(),
  graceMs = 25_000
): boolean {
  return seen > 0 && startedAt < sentAt && now - sentAt > graceMs;
}

// Shared with Qwen's driver, which reads its notices the same way; still
// exported from here, where its callers and tests have always found it.
export { answerStillOpen };

/**
 * Has an answer whose text has held still for `stillMs` really ended?
 *
 * Yes once its request has closed. Otherwise only after a minute of
 * stillness, so an answer request that never reports its end cannot hold
 * the turn open.
 */
export function answerSettled(open: number, startedAt: number, stillMs: number, now = Date.now()): boolean {
  return !answerStillOpen(open, startedAt, now) || stillMs >= 60_000;
}

/**
 * Check that Enter actually sent the turn, and send it by the button if not.
 *
 * DeepSeek empties its composer the moment it takes a message, so a composer
 * still full two seconds after Enter is a send that did not happen — which
 * the driver used to learn ninety seconds later, as a reply that never came.
 * Qwen's driver learned to check within a second; this one never checked.
 * The page's own notice is read before pressing again, because a refusal
 * that says why — a rate limit — must not be answered with a second send.
 */
export async function confirmSent(
  page: Page,
  explain: () => Promise<DeepSeekError | null>,
  landed: () => boolean
): Promise<void> {
  const empty = `(() => { const el = document.querySelector(${JSON.stringify(COMPOSER)}); return !el || el.value.length === 0; })()`;
  const sent = async (ms: number): Promise<boolean> =>
    page
      .waitForFunction(empty, undefined, { timeout: ms, polling: 100 })
      .then(async (handle) => {
        await handle.dispose().catch(() => {});
        return true;
      })
      .catch(() => false);
  if (await sent(2_000)) return;
  // An answer already on its way is proof the message was taken, whatever
  // the composer shows — and the one control here is send and stop at
  // once, so pressing it now would stop that answer.
  if (landed()) return;
  // A page that refused the message may say why — a rate limit is the one
  // that matters, since a resend is exactly what deepens it.
  const why = await explain();
  if (why) throw why;
  if (landed()) return;
  logger.warn("deepseek", "Enter did not send the turn; pressing the send button");
  await page.click(STOP_BUTTON, { timeout: 3_000 }).catch(() => {});
  if (await sent(3_000)) return;
  throw (await explain()) ?? new DeepSeekError(
    "DeepSeek's composer would not send the turn — neither Enter nor the send button took it.",
    "composer-refused"
  );
}

/**
 * Let the previous answer finish before typing the next message.
 *
 * Past the ceiling the answer is stopped — what a person does with a page
 * that will not finish — rather than typed over.
 */
async function waitForAnswerToEnd(page: Page, signal?: AbortSignal, ceilingMs = 90_000): Promise<void> {
  if (!answerStillOpen(answersOpen, answerStartedAt)) return;
  const began = Date.now();
  while (answerStillOpen(answersOpen, answerStartedAt)) {
    if (signal?.aborted) throw new DeepSeekError("interrupted", "interrupted");
    if (Date.now() - began > ceilingMs) {
      logger.warn("deepseek", "the previous answer was still being written; stopping it before sending", {
        waitedMs: Date.now() - began,
      });
      await stopGenerating(page);
      await page.waitForTimeout(500);
      answersOpen = 0;
      return;
    }
    await page.waitForTimeout(250);
  }
  logger.info("deepseek", "waited for the previous answer to finish before sending", {
    ms: Date.now() - began,
  });
}

export async function closeBrowser(): Promise<void> {
  const open = context;
  context = null;
  // The thread went with the browser: a reopened one starts at the chat
  // root, so the next send must carry the whole transcript, not a delta.
  forgetConversation();
  if (!open) return;
  try {
    await open.close();
  } catch {
    /* already gone */
  }
}

/**
 * The first navigation to the chat, which every caller that arrives meanwhile
 * shares. With the launch shared, two callers at start — the sign-in check
 * and the first message — each found the fresh page off the chat and sent it
 * there at once; one navigation aborted the other (`ERR_ABORTED`, measured at
 * 0.6s into a run) and the send had to be retried. Finding or making the page
 * is inside the shared part too: with no page open, two callers would each
 * make one, and the second would be handed a page nobody navigated.
 */
let landing: Promise<Page> | null = null;

/** The page to work in, on DeepSeek, created if the context has none. */
export async function chatPage(opts: OpenOptions = {}): Promise<Page> {
  const ctx = await openBrowser(opts);
  const open = ctx.pages()[0];
  if (open && open.url().startsWith(DEEPSEEK_CHAT_URL)) return open;
  if (!landing) {
    landing = (async () => {
      const page = ctx.pages()[0] ?? (await ctx.newPage());
      if (!page.url().startsWith(DEEPSEEK_CHAT_URL)) await gotoChat(page);
      return page;
    })().finally(() => {
      landing = null;
    });
  }
  return landing;
}

/** Read the session out of a page's localStorage. */
export async function readStorage(page: Page): Promise<Record<string, string | null>> {
  return withTimeout(
    page.evaluate(
      ([tokenKey, userKey]) => ({
        [tokenKey]: localStorage.getItem(tokenKey),
        [userKey]: localStorage.getItem(userKey),
      }),
      [TOKEN_KEY, USER_KEY]
    ),
    "reading the session"
  );
}

export interface SignedInCheck {
  signedIn: boolean;
  /** A name a person recognises, when the account has one. Never the id. */
  account?: string;
  /** As DeepSeek gives it, which is already masked: `fas*****98@gmail.com`. */
  email?: string;
  /**
   * Why the profile could not be read, when that is what happened.
   *
   * "Not signed in" and "could not look" are different answers, and this
   * check used to give the first for both: a profile still held by a Chrome
   * that had not finished exiting threw, the throw was logged and swallowed,
   * and the user was told there was no session — after signing in. Reported
   * from a new machine, where the sign-in window and the read race hardest.
   */
  error?: string;
}

/**
 * The name on the account, asked of DeepSeek's own endpoint.
 *
 * localStorage holds an id and nothing else — a bare UUID, which is what the
 * sidebar was showing where a name belongs. `/api/v0/users/current` has the
 * rest, behind the same token the page uses, and returns the masked email
 * DeepSeek chooses to show plus the name from whichever identity provider the
 * account was created with.
 *
 * Asked from inside the page so the request carries the session the way the
 * app's own do, and treated as cosmetic throughout: any failure returns
 * nothing and the sidebar falls back to "DeepSeek account". The token is used
 * for the one request and never stored or logged.
 */
/**
 * What DeepSeek itself says about the token in this profile.
 *
 * Three answers, and the third is the one that keeps this honest:
 *
 * - `live`    — the service accepted the token and described the account.
 * - `dead`    — the service refused it. 401 or 403 is DeepSeek saying, in
 *               as many words, that this is not a session.
 * - `unknown` — nobody could ask. Offline, a 5xx, a timeout, a page that
 *               was not ready. Not evidence of anything.
 *
 * This request was already here, and its answer was already being thrown
 * away: it existed to put a name in the sidebar, and every failure — a dead
 * token included — returned the same empty object as a network hiccup. So
 * the one piece of ground truth OnFlip could get about a DeepSeek session
 * was fetched, received, and discarded, while the signed-in decision was
 * made from a string in localStorage.
 *
 * That is the same fault Qwen was shipping for six releases: a token that
 * is present, well-formed and refused. There the remedy had to be inferred
 * from the page's own header, because Qwen offered nothing better. Here the
 * service answers the question directly, and always could.
 *
 * `unknown` deliberately does not mean signed out. Being wrong that way
 * sends somebody to a sign-in they did not need, which is exactly the
 * complaint this whole line of work started from.
 */
export type SessionVerdict = "live" | "dead" | "unknown";

/** What came back from asking DeepSeek, as facts rather than a conclusion. */
export interface SessionAnswer {
  /** HTTP status, or 0 when there was nothing to ask with or nobody answered. */
  status?: number;
  /** Did the request complete at all? False for offline, DNS, a timeout. */
  reached?: boolean;
  /** Did the answer actually describe an account? */
  hasUser?: boolean;
}

/**
 * The rule, kept out of the page so it can be held against every answer.
 *
 * The one case that means signed out is the service refusing the credential.
 * Everything else that goes wrong — offline, a 502, a body that would not
 * parse, a shape that changed — is this code failing to find out, and
 * `unknown` says so. Being wrong in that direction costs a request; being
 * wrong in the other sends somebody to a sign-in they did not need, which is
 * the complaint this entire line of work began with.
 *
 * `status: 0` with `reached: true` is the one odd pair: it means the store
 * had no token to ask with, which is not a service refusal but is certainly
 * not a session either.
 */
export function sessionVerdict(answer: SessionAnswer | null | undefined): SessionVerdict {
  if (!answer || answer.reached !== true) return "unknown";
  const status = answer.status ?? 0;
  if (status === 0) return "dead";
  if (status === 401 || status === 403) return "dead";
  if (status < 200 || status >= 300) return "unknown";
  return answer.hasUser ? "live" : "unknown";
}

async function askDeepSeek(
  page: Page
): Promise<{ verdict: SessionVerdict; name?: string; email?: string }> {
  try {
    const raw = (await Promise.race([
      page.evaluate(`(async () => {
        let token = localStorage.getItem(${JSON.stringify(TOKEN_KEY)}) || "";
        try { token = JSON.parse(token).value || token; } catch (e) {}
        if (!token) return { status: 0, reached: true, hasUser: false };
        let res;
        try {
          res = await fetch("/api/v0/users/current", {
            credentials: "include",
            headers: { authorization: "Bearer " + token },
          });
        } catch (e) {
          return { status: 0, reached: false, hasUser: false };
        }
        let user = null;
        try {
          const body = await res.json();
          user = body && body.data && body.data.biz_data;
        } catch (e) { user = null; }
        return {
          status: res.status,
          reached: true,
          hasUser: Boolean(user),
          name: user ? (user.id_profile || {}).name || "" : "",
          email: user ? user.email || "" : "",
        };
      })()`),
      new Promise((resolve) => setTimeout(() => resolve({ reached: false }), 8_000)),
    ])) as SessionAnswer & { name?: string; email?: string };

    const verdict = sessionVerdict(raw);
    if (verdict !== "live") {
      logger.info("deepseek", "asked the service about the session", {
        verdict,
        status: raw?.status ?? null,
        reached: raw?.reached ?? false,
      });
    }
    return { verdict, name: raw?.name?.trim() || undefined, email: raw?.email?.trim() || undefined };
  } catch {
    return { verdict: "unknown" };
  }
}

/**
 * Does the profile hold a usable session?
 *
 * Opens the profile rather than trusting a file on disk: the token is in a
 * LevelDB that is locked while any browser has the profile open, and reading
 * it any other way is guesswork about a format nobody promised.
 */
export async function checkSignedIn(opts: OpenOptions & { tries?: number } = {}): Promise<SignedInCheck> {
  // Tried more than once because both ways of failing are transient. The
  // profile can still be held by a Chrome that has not finished exiting —
  // seconds, on a cold machine — and the token is written after the app
  // hydrates, so the first read of a good profile can come back empty.
  const tries = Math.max(1, opts.tries ?? 1);
  let lastError: string | undefined;
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      const page = await chatPage(opts);
      // The app writes its session after the first paint, so a check the
      // instant the document exists can read an empty store on a good profile.
      await page.waitForTimeout(2_500);
      const storage = await readStorage(page);
      const ok = isSignedIn(storage);
      if (ok) {
        // The token is there. Whether it still means anything is DeepSeek's
        // to say, and it will say so for the price of the request this line
        // was already making to fill in the account name.
        const asked = await askDeepSeek(page);
        if (asked.verdict === "dead") {
          logger.info("deepseek", "the token is in the profile and the service refuses it", {
            attempt,
          });
          // Same shape as an empty store, because it is the same answer to
          // the person: sign in. Retried like one too — a refusal seen once
          // on a page that was still settling should not end the matter.
          if (attempt === tries) return { signedIn: false };
          await page.waitForTimeout(2_000);
          continue;
        }
        logger.info("deepseek", "checked the session", {
          signedIn: true,
          attempt,
          confirmed: asked.verdict === "live",
        });
        return { signedIn: true, account: asked.name, email: asked.email };
      }
      // An empty store on the last attempt is the answer; before that it may
      // just be early, so give the page another moment and look again.
      if (attempt === tries) {
        logger.info("deepseek", "checked the session", { signedIn: false, attempt });
        return { signedIn: false };
      }
      lastError = undefined;
      await page.waitForTimeout(2_000);
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e);
      logger.warn("deepseek", "could not check the session", { attempt, tries, error: lastError });
      // A failed launch leaves nothing to reuse; drop it so the next attempt
      // opens the profile again rather than reusing a dead context.
      await closeBrowser().catch(() => {});
      if (attempt < tries) await new Promise((r) => setTimeout(r, 2_000));
    }
  }
  // Every attempt threw: say so rather than reporting a session that was
  // never looked for.
  return { signedIn: false, error: lastError };
}

/**
 * Send a turn and wait for the answer.
 *
 * Completion is decided by the reply going quiet rather than by a stop
 * button: DeepSeek's controls carry no aria-label and their class names are
 * hashed, so a selector for the stop control is a selector that breaks on the
 * next deploy. Text that has not changed for three consecutive polls is the
 * signal, which costs a second or so at the end of every turn and does not
 * depend on any class name at all.
 *
 * The composer is filled through the value setter and an input event, not by
 * typing: a twenty-thousand-character system prompt typed key by key takes
 * minutes, and this arrives in one go. Measured on the real composer, which
 * accepted 20,936 characters without truncating.
 */
export interface SendResult {
  reply: string;
  /** How long the answer took to settle, for the log. */
  ms: number;
}

const COMPOSER = "textarea";
/**
 * How the end of an answer is recognised, and what it costs.
 *
 * There is no signal to subscribe to — no disabled composer, no labelled stop
 * control, nothing semantic that changes while DeepSeek writes — so the end
 * is "the text stopped growing". The only question is how finely to look.
 *
 * It used to look every 1.2 seconds and wait for three unchanged reads, which
 * put 3.6 seconds of dead time after every answer: a two-character reply took
 * 7.8 seconds, and the app felt slower than the same chat in a browser for a
 * reason that was entirely OnFlip's. Reading the page costs 1–8ms, measured
 * during a live generation, so looking often is free and the coarse interval
 * bought nothing.
 *
 * 350ms with six unchanged reads keeps a 2.1-second stillness window — still
 * long enough to ride out a pause mid-stream — while cutting about a second
 * and a half off every turn and tripling how often the answer updates on
 * screen as it arrives.
 */
const SETTLE_POLLS = 6;
/**
 * The same stillness once the answer's own request has closed.
 *
 * Measured: the stream ended at 4.72s and the answer was taken at 7.14s —
 * 2.1 seconds of stillness spent confirming what the wire had already said.
 * Two polls cover the page rendering the last frame.
 */
const SETTLE_POLLS_ANSWERED = 2;
const POLL_MS = 350;
/** How long the page may show nothing new before the send is called failed. */
const SILENCE_MS = 90_000;

/** How often to ask the page whether it has already said no. */
const SERVICE_CHECK_MS = 4_000;

/** The last assistant reply, and how many are mounted, in one read. */
export async function readLast(page: Page): Promise<{ text: string; count: number }> {
  const nodes = (await withTimeout(page.evaluate(EXTRACT_REPLY_SCRIPT), "reading the reply").catch(
    () => null
  )) as unknown;
  const count = await withTimeout(
    page.$$eval(ASSISTANT_SELECTOR, (els) => els.length),
    "counting the replies"
  ).catch(() => 0);
  return { text: nodes ? toMarkdown(nodes as never) : "", count };
}

/**
 * Press DeepSeek's own stop button.
 *
 * While it writes, the send control becomes a stop control — same element,
 * `ds-button--primary`, with a rounded square where the arrow was. Clicking
 * it is what actually halts generation; abandoning the poll loop only stops
 * OnFlip watching, and leaves the page writing an answer nobody will read
 * into a thread the next turn will append to.
 *
 * Best-effort by design. If the button has gone the generation has already
 * finished, which is the outcome being asked for.
 */
async function stopGenerating(page: Page): Promise<void> {
  // Logged either way, because the two outcomes look identical from outside:
  // a turn that stopped, and a turn OnFlip stopped watching while the page
  // wrote on. This line is the difference, and a silent failure here is the
  // second one wearing the first one's clothes.
  try {
    // Playwright's own click, not a synthetic one dispatched from inside the
    // page. The first version called `.click()` on whatever sits under the
    // button's centre, which is the icon — an SVGElement, which has no
    // `click()` method. It threw on every stop, the throw was swallowed, and
    // the result was precisely the failure above: the turn ended in the app
    // while DeepSeek carried on writing. A real input event has no such gap,
    // and it lands on the icon or the button equally.
    await page.click(STOP_BUTTON, { timeout: 3_000 });
    logger.info("deepseek", "stop pressed", { clicked: true });
  } catch (e) {
    // Not necessarily a failure: the button is gone the moment the answer
    // finishes, which is the outcome being asked for.
    logger.info("deepseek", "stop not pressed", {
      why: e instanceof Error ? e.message.split("\n")[0].slice(0, 120) : String(e).slice(0, 120),
    });
  }
}

export async function sendTurn(
  text: string,
  opts: OpenOptions & {
    timeoutMs?: number;
    signal?: AbortSignal;
    model?: string;
    thinking?: string;
    configureThinking?: boolean;
    fresh?: boolean;
    /**
     * Called with the answer so far, each time it grows.
     *
     * The reply is polled rather than streamed — DeepSeek's page gives no
     * event to subscribe to — but it is polled every 1.2 seconds anyway to
     * decide when the answer has settled, and handing that partial text back
     * costs nothing. Without it a turn shows "working" for a minute and then
     * the whole answer at once, which reads as a hang rather than as thinking.
     */
    onProgress?: (partial: string) => void;
  } = {}
): Promise<SendResult> {
  const started = Date.now();
  // The floor between messages that ChatGPT's and Qwen's drivers have kept
  // since an account was told it was sending too quickly. This driver had
  // none: a tool loop that finished in milliseconds sent its next message in
  // milliseconds, which is a rate no person reaches and a limiter notices.
  // And the rate DeepSeek enforces without saying so: see `rateWaitMs`.
  await keepToRate(opts.signal);
  let page = await chatPage(opts);
  if (pendingNewChat) {
    // Opening a conversation is the expensive request, and a compaction, a
    // lost thread or a recovery each open one — paced like the others.
    await paceNewChat(opts.signal);
    if (opts.signal?.aborted) throw new DeepSeekError("interrupted", "interrupted");
    await gotoChat(page);
    await page.waitForTimeout(2_000);
    pendingNewChat = false;
  }
  // Never type into a page that is still writing the last answer.
  await waitForAnswerToEnd(page, opts.signal);
  if (opts.signal?.aborted) throw new DeepSeekError("interrupted", "interrupted");
  // Apply settings to the page that will actually receive the message,
  // after any reset navigation has replaced the previous conversation.
  if (opts.fresh && modeFor(opts.model) !== "default") await setMode(modeFor(opts.model));
  if ((opts.configureThinking || opts.thinking !== undefined) && !(await setDeepThink(wantsDeepThink(opts.thinking)))) {
    throw new DeepSeekError("DeepSeek's thinking setting could not be verified. Refresh the chat and try again.", "composer-refused");
  }
  // Both signals, because neither is sufficient alone. The node count is not
  // monotonic — DeepSeek renders the transcript into a virtual list and
  // unmounts what scrolls out of view, measured at four visible nodes after
  // five turns — so waiting for it to grow hangs forever on a long
  // conversation. The last reply's text catches that; the count catches the
  // rarer case of a model repeating itself word for word.
  const before = await readLast(page);
  // What the page already said, so a notice is only ever something new.
  const pageBefore = pageLines(await bodyText(page));

  await attachPending(page);

  await page.click(COMPOSER);
  // A string rather than a callback: this package is built without the DOM
  // library, so nothing here may name `document`. The same reason the
  // extractor is a script.
  const fill = `(() => {
    const el = document.querySelector(${JSON.stringify(COMPOSER)});
    if (!el) return -1;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    setter.call(el, ${JSON.stringify(text)});
    el.dispatchEvent(new Event("input", { bubbles: true }));
    return el.value.length;
  })()`;
  const accepted = (await withTimeout(page.evaluate(fill), "typing the message").catch((e) => {
    throw new DeepSeekError(e instanceof Error ? e.message : String(e), "composer-entry");
  })) as number;
  // The page not being ready is the failure one retry fixes, so say so in
  // the code rather than leaving it to be guessed from the sentence.
  if (accepted < 0) {
    throw new DeepSeekError("DeepSeek's composer was not on the page.", "composer-refused");
  }
  if (accepted < text.length) {
    throw new DeepSeekError(`DeepSeek's composer accepted only ${accepted} of ${text.length} characters. Nothing was sent; compact the session and try again.`, "message-refused");
  }
  await page.waitForTimeout(300);
  if (opts.signal?.aborted) throw new DeepSeekError("interrupted", "interrupted");
  assertNotCoolingDown();
  const sentAt = Date.now();
  await page.keyboard.press("Enter");
  await confirmSent(
    page,
    async () => {
      const refused = answerFailureSince(sentAt);
      if (refused) return refused;
      const said = await serviceMessage(page, pageBefore, text);
      return said ? serviceError(said) : null;
    },
    () => answerStartedAt >= sentAt
  );

  const deadline = Date.now() + (opts.timeoutMs ?? 10 * 60_000);
  /** When the reply's text last changed, as opposed to when it last differed from before the send. */
  let textChangedAt = Date.now();
  let last: string | null = null;
  let completed = false;
  let quiet = 0;
  let recovered = false;
  let lastChange = Date.now();
  // First look a few seconds in: the page needs a moment to render what
  // it is going to say, and a check at zero would read an empty shell.
  let lastServiceCheck = Date.now();
  while (Date.now() < deadline) {
    try {
      // Stop means stop. Without this the signal was accepted and ignored:
      // the UI showed the turn ended while the loop kept polling and the page
      // kept generating, so the next turn began behind an answer still being
      // written.
      if (opts.signal?.aborted) {
        await stopGenerating(page);
        throw new DeepSeekError("interrupted", "interrupted");
      }
      await page.waitForTimeout(POLL_MS);
      const refused = answerFailureSince(sentAt);
      if (refused) throw refused;
      const now = await readLast(page);
      const fresh = now.count > before.count || now.text !== before.text;
      if (!fresh || !now.text) {
        // Before waiting the window out: is the page already saying why
        // nothing is coming? Checked on a slow timer rather than every
        // poll - reading the whole body three times a second to catch a
        // sentence that persists would cost more than it saves.
        // Not while the answer's request is open: DeepThink writes the
        // model's reasoning onto the page first (see `mayReadNotice`).
        if (
          mayReadNotice(Boolean(last), answersOpen, answerStartedAt) &&
          Date.now() - lastServiceCheck > SERVICE_CHECK_MS
        ) {
          lastServiceCheck = Date.now();
          const said = await serviceMessage(page, pageBefore, text);
          if (said) throw serviceError(said);
        }
        // No answer request long after the send: the answer is not coming,
        // and waiting out the full window only delays the resend that works.
        if (!last && answerNeverStarted(answersSeen, answerStartedAt, sentAt)) {
          logger.warn("deepseek", "the message was taken but no answer request went out", {
            sinceSendMs: Date.now() - sentAt,
          });
          throw new DeepSeekError(
            "DeepSeek took the message but never started answering it. Sending it again.",
            "send-not-landed"
          );
        }
        // Nothing has moved. A reply that has not started at all within the
        // silence window is a failure worth reporting, not something to sit
        // on until the ten-minute deadline while the UI says "working".
        if (Date.now() - lastChange > SILENCE_MS) {
          // Which of the two it is, not a sentence saying it might be
          // either. The session is right there in the page's own storage,
          // so there is nothing to guess about: a profile that is signed
          // out cannot be fixed by sending again, and one that is not is
          // the case that always could have been.
          const storage = await readStorage(page).catch(() => ({}));
          if (!isSignedIn(storage)) {
            throw new DeepSeekError(
              "The browser profile is signed out of DeepSeek, so the message went nowhere. Sign in from the account menu, then send again.",
              "signed-out"
            );
          }
          throw new DeepSeekError(
            `DeepSeek did not start answering within ${SILENCE_MS / 1_000}s. The session is still valid, so the send did not land.`,
            "send-not-landed"
          );
        }
        continue;
      }
      lastChange = Date.now();
      if (now.text === last) quiet++;
      else {
        quiet = 0;
        textChangedAt = Date.now();
        // Only on a change, so a settled answer is not re-emitted three times
        // while the loop confirms it has stopped growing.
        opts.onProgress?.(now.text);
      }
      last = now.text;
      // Still text is only the end when the answer's request has closed
      // too: a pause mid-answer is not an ending (see `ANSWER_REQUEST`).
      // This send's answer request has come and gone: the wire says the
      // answer is over, and the text only has to finish rendering.
      const answered = answerStartedAt >= sentAt - 1_000 && !answerStillOpen(answersOpen, answerStartedAt);
      const need = answered ? SETTLE_POLLS_ANSWERED : SETTLE_POLLS;
      if (quiet >= need && answerSettled(answersOpen, answerStartedAt, Date.now() - textChangedAt)) {
        completed = true;
        break;
      }
    } catch (e) {
      // A renderer that died mid-answer, seen once on a long conversation.
      // The turn was already sent, so this reopens and reads rather than
      // sending again — a resend would ask the model the same thing twice and
      // run whatever it answered twice with it.
      const message = e instanceof Error ? e.message : String(e);
      if (recovered || !/crash|Target closed|Session closed|has been closed/i.test(message)) throw e;
      recovered = true;
      logger.warn("deepseek", "the page died mid-answer; reopening to read the reply", {
        error: message.slice(0, 120),
      });
      const answering = page.url();
      await closeBrowser();
      page = await chatPage(opts);
      // The reply is in the conversation, not at the chat root a reopened
      // browser lands on.
      if (/\/chat\/s\//.test(answering)) {
        await page.goto(answering, { waitUntil: "domcontentloaded", timeout: 60_000 }).catch(() => {});
      }
      await page.waitForTimeout(4_000);
      quiet = 0;
    }
  }
  // Only a confirmed finish may reach the tool parser.
  if (!completed || last === null) {
    await stopGenerating(page);
    throw new DeepSeekError("DeepSeek did not finish answering before the reply deadline. No tools from the incomplete reply were executed.", "service-error");
  }
  noteConversation(page.url());
  const ms = Date.now() - started;
  logger.info("deepseek", "turn answered", { chars: last.length, ms });
  return { reply: last, ms };
}

/**
 * The conversation the driver is in, if any.
 *
 * DeepSeek puts the id in the path once a chat has a first message; a fresh
 * one sits at the root. The transport reads this to know whether the thread
 * it has been appending to still exists — if it does not, the whole
 * transcript has to be replayed.
 */
let conversationId: string | null = null;

export function currentConversationId(): string | null {
  return conversationId;
}

function forgetConversation(): void {
  conversationId = null;
}

/**
 * The conversation, but only if the page is actually on it.
 *
 * The transport decides from this whether it may send just the new
 * messages. The id alone was not enough: it outlived the browser — Stop
 * closes it after five seconds, a crash reopens it — and the reopened page
 * sits at the chat root, so "continue" went out as the entire content of a
 * fresh chat with no system prompt and no history, and the model answered
 * like the plain web app from then on.
 */
export function confirmConversation(): string | null {
  if (!conversationId) return null;
  const page = context?.pages()[0];
  if (!page || !page.url().includes(conversationId)) {
    logger.info("deepseek", "the page is not on the conversation any more; replaying", {
      conversation: conversationId,
      url: page ? page.url() : null,
    });
    forgetConversation();
    return null;
  }
  return conversationId;
}

/** Abandon the current thread; the next send starts a new one. */
export function newChat(): void {
  conversationId = null;
  pendingNewChat = true;
}

let pendingNewChat = false;

/** Note the conversation from the page's URL, e.g. /a/chat/s/<id>. */
/** Exported for the tests of this bookkeeping; the driver calls it after every answer. */
export function noteConversation(url: string): void {
  const m = /\/a\/chat\/s\/([0-9a-f-]{8,})/i.exec(url) || /\/chat\/s\/([0-9a-f-]{8,})/i.exec(url);
  conversationId = m ? m[1] : conversationId;
}

/**
 * Are the two selectors this driver depends on still on the page?
 *
 * Small on purpose. ChatGPT's driver reads a dozen things from its DOM and
 * needs a census; this one needs a composer to type into and a node to read
 * the answer out of, and if either has moved, nothing else matters.
 */
/**
 * The handles OnFlip drives on DeepSeek's page, by name.
 *
 * A list rather than scattered queries, because the failure this exists to
 * catch is silent: the service redesigns its page, a click finds nothing,
 * and nothing happens. On 14 September 2026 DeepSeek unified Instant,
 * Expert and Vision; the radio group went with them, and OnFlip's picker
 * went on offering all three - each one doing nothing at all - because the
 * old check looked only for the composer.
 *
 * `expect` is the point. A control that should be there and is not is a
 * break. A control that was retired and comes back is also news, because
 * it means a choice exists again that OnFlip is no longer making.
 * `optional` is for the parts that only exist once a reply is on screen.
 */
const DEEPSEEK_CONTRACT: {
  id: string;
  what: string;
  selector: string;
  expect: "present" | "absent" | "optional";
}[] = [
  { id: "composer", what: "the message box", selector: "textarea", expect: "present" },
  {
    id: "sendControl",
    what: "the send and stop button",
    selector: ".ds-button--primary",
    expect: "present",
  },
  {
    id: "deepThink",
    what: "the DeepThink toggle, which carries the thinking setting",
    selector: ".ds-toggle-button[aria-pressed]",
    expect: "present",
  },
  {
    id: "fileInput",
    what: "the attachment input",
    selector: "input[type=file]",
    expect: "present",
  },
  {
    id: "modelChooser",
    what: "the Instant/Expert/Vision chooser, retired on 14 September 2026",
    selector: "[role=radio][data-model-type]",
    expect: "absent",
  },
  {
    id: "assistantReply",
    what: "where a reply is read from",
    selector: ".ds-markdown.ds-assistant-message-main-content",
    expect: "optional",
  },
  { id: "codeBlock", what: "a code block in a reply", selector: ".md-code-block", expect: "optional" },
];

/**
 * Hold DeepSeek's page against that contract and say what has moved.
 *
 * Read-only and safe to run at any time: it counts elements and touches
 * nothing. The detail is written for someone who will have to fix it, so
 * it names the control rather than the selector.
 */
export async function checkSelectors(): Promise<{
  ok: boolean;
  matches: Record<string, number>;
  detail: string;
}> {
  try {
    const page = await chatPage();
    // The composer mounts after the shell, so a census taken the instant
    // the document is ready reports a drift that is really a race.
    await page.waitForSelector("textarea", { timeout: 15_000, state: "attached" }).catch(() => null);
    // One census in one round trip, built from the contract so a selector
    // can never be checked here and used somewhere else.
    const script =
      "({" +
      DEEPSEEK_CONTRACT.map(
        (c) =>
          JSON.stringify(c.id) +
          ": document.querySelectorAll(" +
          JSON.stringify(c.selector) +
          ").length"
      ).join(",") +
      "})";
    const matches = (await withTimeout(page.evaluate(script), "reading the page")) as Record<string, number>;

    const broken: string[] = [];
    const returned: string[] = [];
    for (const c of DEEPSEEK_CONTRACT) {
      const n = matches[c.id] ?? 0;
      if (c.expect === "present" && n === 0) broken.push(c.what);
      if (c.expect === "absent" && n > 0) returned.push(c.what);
    }

    logger.info("deepseek", "checked the page against the contract", { matches, broken, returned });

    if (broken.length) {
      return {
        ok: false,
        matches,
        detail:
          "DeepSeek's page has changed: " +
          broken.join("; ") +
          " could not be found. Either the profile is signed out, or the page was redesigned and this part of OnFlip needs updating.",
      };
    }
    if (returned.length) {
      return {
        ok: false,
        matches,
        detail:
          "DeepSeek has brought something back: " +
          returned.join("; ") +
          " is on the page again, and OnFlip is no longer using it.",
      };
    }
    return {
      ok: true,
      matches,
      detail: "Everything OnFlip drives on DeepSeek's page is where it should be.",
    };
  } catch (e) {
    return {
      ok: false,
      matches: {},
      detail: `Could not reach DeepSeek: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

/**
 * DeepSeek's reasoning switch.
 *
 * Not levels — one toggle beside the composer, labelled "Deep thinking" in
 * whatever language the account is set to. So OnFlip's four levels collapse
 * to two here, and `wantsDeepThink` decides which side of the line a level
 * falls on.
 *
 * Found by `aria-pressed` rather than by class. Everything else on that page
 * is hashed — `f79352dc`, `_6dbc175` — and will change on their next deploy,
 * but the toggle carries a real ARIA state, which is both how its current
 * position is read and the only durable handle on it. The label match is a
 * fallback across the languages the UI ships in, and the first toggle is the
 * last resort: DeepThink sits left of search.
 */
export function wantsDeepThink(level: string | undefined): boolean {
  return level === "low" || level === "medium" || level === "high";
}

const DEEP_THINK_LABELS = "deepthink|deep think|глубок|深度思考|chuqur";

export async function setDeepThink(on: boolean): Promise<boolean> {
  try {
    const page = await chatPage();
    // The composer's toggles render about two seconds after the document, so
    // a query the moment the page is ready finds nothing and every turn
    // silently runs at whatever effort was left over. Waited for rather than
    // slept past, so a fast machine is not punished and a slow one still works.
    await page
      .waitForSelector(".ds-toggle-button", { timeout: 15_000, state: "attached" })
      .catch(() => null);
    const script = (want: boolean) => `(() => {
      const labels = /${DEEP_THINK_LABELS}/i;
      const toggles = Array.from(document.querySelectorAll(".ds-toggle-button"));
      const el = toggles.find((t) => labels.test(t.textContent || "")) || toggles[0];
      if (!el) return { found: false, state: null };
      const state = el.getAttribute("aria-pressed") === "true";
      if (state !== ${want}) {
        const r = el.getBoundingClientRect();
        (document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) || el).click();
      }
      return { found: true, state };
    })()`;
    const before = (await withTimeout(page.evaluate(script(on)), "setting deep thinking")) as {
      found: boolean;
      state: boolean | null;
    };
    if (!before.found) {
      logger.warn("deepseek", "the deep-thinking toggle was not on the page");
      return false;
    }
    if (before.state === on) return true;
    // Confirm rather than assume: a click that did not land would otherwise
    // leave every turn running at the wrong effort, silently.
    await page.waitForTimeout(600);
    const after = (await withTimeout(page.evaluate(script(on)), "setting deep thinking")) as {
      state: boolean | null;
    };
    const ok = after.state === on;
    logger.info("deepseek", "deep thinking", { wanted: on, applied: ok });
    return ok;
  } catch (e) {
    logger.warn("deepseek", "could not set deep thinking", {
      error: e instanceof Error ? e.message : String(e),
    });
    return false;
  }
}

/**
 * The page's own mode names, for a chooser it no longer shows.
 *
 * DeepSeek unified the three modes on 14 September 2026 and the radio
 * group went with them. This is kept rather than deleted because the
 * cost of keeping it is a few lines and the cost of being wrong about
 * that is a silent no-op - which is exactly what this file has just
 * been fixed for. If a chooser comes back, it starts working again.
 */
export const DEEPSEEK_MODES = {
  "deepseek-chat": "default",
  "deepseek-instant": "default",
  "deepseek-expert": "expert",
  "deepseek-vision": "vision",
} as const;

export type DeepSeekModel = keyof typeof DEEPSEEK_MODES;

/** The page's mode for a model slug, defaulting to Instant. */
export function modeFor(slug: string | undefined): string {
  return DEEPSEEK_MODES[(slug ?? "") as DeepSeekModel] ?? "default";
}

/**
 * Choose a mode, when the page is still offering a choice.
 *
 * Answers false when the group is absent, which has two causes and used
 * to be read as only one. Mid-conversation the control is genuinely gone
 * and that is not a fault. But since 14 September 2026 it is gone on a
 * fresh chat too, because DeepSeek unified the modes — and reading that
 * as the harmless case is how a picker went on offering Instant, Expert
 * and Vision while every one of them did nothing.
 *
 * So absence is now said out loud once per attempt, at info because it
 * is the expected state today and not a failure, and the caller only
 * asks when there is more than one model to ask about.
 */
export async function setMode(mode: string): Promise<boolean> {
  try {
    const page = await chatPage();
    const script = (want: string) => `(() => {
      const radios = Array.from(document.querySelectorAll("[role=radio][data-model-type]"));
      if (!radios.length) return { present: false, current: null };
      const el = radios.find((r) => r.getAttribute("data-model-type") === ${JSON.stringify(want)});
      const current = (radios.find((r) => r.getAttribute("aria-checked") === "true") || {})
        .getAttribute ? radios.find((r) => r.getAttribute("aria-checked") === "true").getAttribute("data-model-type") : null;
      if (!el) return { present: true, current, missing: true };
      if (current !== ${JSON.stringify(want)}) {
        const b = el.getBoundingClientRect();
        (document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2) || el).click();
      }
      return { present: true, current };
    })()`;
    const before = (await withTimeout(page.evaluate(script(mode)), "choosing the mode")) as {
      present: boolean;
      current: string | null;
      missing?: boolean;
    };
    if (!before.present) {
      // The state since the modes were unified. Said at info rather than
      // warn because it is expected and not a failure - but said, because
      // the version of this that said nothing is what let a picker go on
      // offering three choices that did nothing.
      logger.info("deepseek", "no model chooser on the page", { wanted: mode });
      return false;
    }
    if (before.missing) {
      logger.warn("deepseek", "that mode is not offered on this account", { mode });
      return false;
    }
    if (before.current === mode) return true;
    await page.waitForTimeout(700);
    const after = (await withTimeout(page.evaluate(script(mode)), "choosing the mode")) as {
      current: string | null;
    };
    const ok = after.current === mode;
    logger.info("deepseek", "mode", { wanted: mode, applied: ok, was: before.current });
    return ok;
  } catch (e) {
    logger.warn("deepseek", "could not set the mode", {
      error: e instanceof Error ? e.message : String(e),
    });
    return false;
  }
}

/**
 * Files to attach to the next turn.
 *
 * DeepSeek does take attachments — a hidden multiple file input beside the
 * composer, accepting images among a long list of types — which an earlier
 * version of this provider did not know, and refused them instead. Reported
 * from the field in the worst possible case: Vision mode selected, a
 * screenshot attached, and the send going out with no image at all.
 *
 * Queued rather than sent immediately, because they belong to a turn: the
 * transport hands over text and files together, and a file left over from an
 * abandoned turn must not ride along with the next one.
 */
let pendingFiles: string[] = [];

export function queueAttachments(paths: string[]): void {
  pendingFiles = paths.filter((p) => p && fs.existsSync(p));
}

/** Put the queued files in the composer and wait for the page to take them. */
async function attachPending(page: Page): Promise<void> {
  const files = pendingFiles;
  pendingFiles = [];
  if (!files.length) return;

  const input = await page.waitForSelector("input[type=file]", { state: "attached", timeout: 15_000 }).catch(() => null);
  if (!input) {
    logger.warn("deepseek", "no file input on the page; the turn goes without its attachments", {
      files: files.length,
    });
    return;
  }
  // Wait for the page to show them. Sending before the upload finishes is how
  // a turn arrives describing an image that is not there — the failure this
  // whole path exists to avoid, and it is silent.
  //
  // Two signals, because an image and a document appear differently. An image
  // gets a thumbnail: a `blob:` <img> in the composer, up within about half a
  // second. Anything else gets a card with its name on it. The first version
  // of this check looked only for the name, which is the one thing an image
  // never shows — and OnFlip saves a pasted screenshot under a UUID — so it
  // waited its full minute on every send and then went out anyway.
  const names = files.map((f) => path.basename(f));
  const probe = `(() => {
    const imgs = Array.prototype.filter.call(
      document.querySelectorAll('img'),
      function (i) { return /^blob:|^data:/.test(i.src); }
    ).length;
    const text = document.body ? document.body.innerText : "";
    const named = ${JSON.stringify(names)}.filter(function (n) {
      return text.indexOf(n) !== -1;
    }).length;
    return { imgs: imgs, named: named };
  })()`;
  const look = () =>
    withTimeout(page.evaluate(probe), "checking the attachment").catch(() => ({ imgs: 0, named: 0 })) as Promise<{
      imgs: number;
      named: number;
    }>;

  const before = await look();
  await input.setInputFiles(files);

  let ok = false;
  for (let i = 0; i < 30 && !ok; i++) {
    await page.waitForTimeout(300);
    const now = await look();
    ok = now.imgs > before.imgs || now.named > before.named;
  }
  logger.info("deepseek", "attached files", { count: files.length, confirmed: ok });
  if (!ok) logger.warn("deepseek", "nothing appeared in the composer; sending anyway", { names });
  // A moment for the upload to finish behind the thumbnail.
  await page.waitForTimeout(800);
}
