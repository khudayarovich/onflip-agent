import * as fs from "node:fs";
import * as path from "node:path";
import { loadConfig, saveConfig, updateConfig, writeFileAtomically } from "../config";
import { withFileLockSync } from "../file-lock";
import { logger } from "../log";
import { providerLabel, providerStateDir } from "../providers/id";

/**
 * Knowing when to stop.
 *
 * ChatGPT answers overload and abuse checks with an HTTP error, and the worst
 * possible response is another request. An earlier version retried a 403
 * twice, two and four seconds apart, which is exactly the shape an anti-abuse
 * system is watching for — so a soft, self-clearing block turns into a longer
 * one.
 *
 * The rule here is: a failure that will not clear by trying again never gets
 * tried again, and a failure that says "you are going too fast" starts a
 * cooldown that outlives the process. Restarting the CLI and immediately
 * sending again is the most natural thing for a person to do, and the one
 * thing that most reliably deepens a block.
 */

export type FailureKind =
  /** Transient. Worth one more go. */
  | "retry"
  /** Will not clear by retrying, but is not a rate limit either. */
  | "fatal"
  /** The account or device is being throttled. Stop, and wait. */
  | "cooldown";

/**
 * What went wrong, said in a word the code can match on.
 *
 * Until this existed the only thing a failure carried was its English
 * sentence, and `classifyFailure` read that sentence — so the message was
 * simultaneously the text shown to the user and the key that decided whether
 * to retry. Three separate regressions came out of that: a composer stumble
 * whose advice ended "run `onflip login`" was classified fatal by the word
 * "login"; a send failure whose advice said "rate-limited" became a persisted
 * five-minute cooldown; and the real 403 was missed because the wording it
 * arrives with is nothing like the wording that was being matched. Each was
 * fixed by adding another regex above the one that misfired, which is the
 * shape of a taxonomy that cannot be got right.
 *
 * A code is set at the throw site, where what happened is actually known.
 * The regex ladder stays as the fallback for the many `new Error(string)`
 * throws that carry no code, so nothing has to be converted at once — but a
 * coded failure never consults it, and its message is then free to say
 * whatever is most useful to the person reading it.
 */
export type FailureCode =
  /** The abuse check fired. Never retry. */
  | "unusual-activity"
  /** An explicit rate limit: HTTP 429, or the page's own throttle notice. */
  | "throttled"
  /** HTTP 403 with no more specific reading. */
  | "refused"
  /** The message went in but neither send button nor Enter would send it. */
  | "composer-refused"
  /**
   * A new chat refused this message but would take a one-character one: the
   * message itself is the problem (its size, in practice), so the retry
   * sends less rather than the same again.
   */
  | "message-refused"
  /** The message could not be typed into the composer at all. */
  | "composer-entry"
  /** Submitted, but the user's turn never appeared on the page. */
  | "send-not-landed"
  /** The page is anonymous and the stored session has not fixed it yet. */
  | "anonymous"
  /** The page lost the live thread; the transcript needs replaying. */
  | "chat-lost"
  /** No usable session at all. Only a sign-in fixes this. */
  | "signed-out"
  /** ChatGPT's own error page came back instead of a reply. */
  | "service-error"
  /** A request/model/settings problem that requires a change, not a resend. */
  | "invalid-request"
  /**
   * The service wants a person to prove they are one. Never resent, since a
   * resend is what these checks watch for, and no cooldown either: the check
   * ends when somebody passes it, not when a clock runs out, and a pause
   * would refuse the very next message after they had.
   */
  | "human-check"
  /** The user stopped it. */
  | "interrupted";

/** Default quiet period when the server does not name one. */
const DEFAULT_COOLDOWN_SECONDS = 15 * 60;

/**
 * The shortest pause a throttle gets, whatever the server said.
 *
 * `ONFLIP_MIN_THROTTLE_SECONDS` lowers it for a test that has to watch a
 * whole cooldown pass; read live, so each test answers for its own setting.
 */
function minThrottleSeconds(): number {
  const override = Number(process.env.ONFLIP_MIN_THROTTLE_SECONDS);
  return Number.isFinite(override) && override > 0 ? override : 30;
}

function retryDelay(message: string, fallback: number): number {
  const after = /retry[- ]after[":\s]+(\d+)(?![\d.e+-])/i.exec(message);
  const seconds = after ? Number(after[1]) : NaN;
  // Hours and days are legitimate waits. Reject values that cannot be
  // represented as a JavaScript date instead of shortening a real throttle.
  return Number.isFinite(seconds) && seconds <= (8.64e15 - Date.now()) / 1000
    ? Math.max(minThrottleSeconds(), seconds) : fallback;
}

/** How each code is treated, when one is present. */
const BY_CODE: Record<FailureCode, { kind: FailureKind; seconds: number }> = {
  "unusual-activity": { kind: "cooldown", seconds: DEFAULT_COOLDOWN_SECONDS },
  throttled: { kind: "cooldown", seconds: 5 * 60 },
  refused: { kind: "cooldown", seconds: DEFAULT_COOLDOWN_SECONDS },
  "composer-refused": { kind: "retry", seconds: 0 },
  "message-refused": { kind: "retry", seconds: 0 },
  "composer-entry": { kind: "retry", seconds: 0 },
  "send-not-landed": { kind: "retry", seconds: 0 },
  anonymous: { kind: "retry", seconds: 0 },
  "chat-lost": { kind: "retry", seconds: 0 },
  "signed-out": { kind: "fatal", seconds: 0 },
  "service-error": { kind: "retry", seconds: 0 },
  "invalid-request": { kind: "fatal", seconds: 0 },
  "human-check": { kind: "fatal", seconds: 0 },
  interrupted: { kind: "fatal", seconds: 0 },
};

function isFailureCode(value: unknown): value is FailureCode {
  return typeof value === "string" && Object.hasOwn(BY_CODE, value);
}

/**
 * The code an error carries, if it carries one.
 *
 * Read by duck typing rather than by importing the error class: this module
 * is imported by the transport that defines that class, and the classifier
 * has no business depending on the thing it classifies.
 */
export function failureCodeOf(e: unknown): FailureCode | undefined {
  const code = (e as { code?: unknown } | null)?.code;
  return isFailureCode(code) ? code : undefined;
}

interface Classification {
  kind: FailureKind;
  /** How long to stay quiet, in seconds, for a cooldown. */
  seconds: number;
  /** What to tell the user. */
  reason: string;
}

export function classifyFailure(message: string, code?: FailureCode): Classification {
  const m = message || "";

  // A failure that knows what it is does not get guessed at. The message is
  // still what the user reads; it just no longer decides anything.
  if (code) {
    const { kind, seconds } = BY_CODE[code];
    // A throttle may name its own delay, and honouring it beats a default —
    // with a floor, now that the figure comes straight off the server's
    // header: a `Retry-After: 0` would otherwise make the "cooldown" end
    // the moment it began, and the next send would go into the throttle.
    if (code === "throttled") {
      return { kind, seconds: retryDelay(m, seconds), reason: m };
    }
    return { kind, seconds, reason: m };
  }

  // The abuse check. This is the one that arrives when requests do not look
  // like they came from a browser, and it is emphatically not retryable.
  if (/unusual activity/i.test(m)) {
    return {
      kind: "cooldown",
      seconds: DEFAULT_COOLDOWN_SECONDS,
      reason:
        "ChatGPT flagged the request as unusual activity. That check fires on requests that do not look like they came from a browser, and retrying makes it worse.",
    };
  }

  // The transport's own send-path failures, tested before the throttle
  // patterns because their advice text used to say "rate-limited" — and this
  // function read the advice. Same disease as the composer-entry case below,
  // second outbreak: a composer that would not clear became a persisted
  // five-minute cooldown, three times in one evening, when what it usually
  // means is the page was not ready and one retry fixes it. A genuine
  // throttle still cools down through the signals ChatGPT itself sends — an
  // HTTP 429 in an error, or a "you've reached your limit" reply.
  // "anonymous mode … could not be restored" is in this list for the fatal
  // patterns' sake rather than the throttle's: its advice ends "refresh the
  // session with the CLI, and the word "login" is what the fatal
  // test matches on. The failure itself healed on retry both times it was
  // seen — the recovery reload runs again on each attempt.
  if (
    /would not accept it|typed but never sent|never showed it working|anonymous mode and the session could not be restored/i.test(
      m
    )
  ) {
    return { kind: "retry", seconds: 0, reason: m };
  }

  if (/HTTP 429|too many requests|rate.?limit/i.test(m)) {
    // Honour a server-supplied delay when there is one.
    const seconds = retryDelay(m, 5 * 60);
    return {
      kind: "cooldown",
      seconds,
      reason: "ChatGPT is rate-limiting this account.",
    };
  }

  if (/HTTP 403/.test(m)) {
    return {
      kind: "cooldown",
      seconds: DEFAULT_COOLDOWN_SECONDS,
      reason: "ChatGPT refused the request (403).",
    };
  }

  // The composer refusing the message is the page not being ready yet — the
  // exact failure a short retry fixes, measured on every cold start of this
  // machine. It must be tested before the fatal patterns below: its advice
  // text once ended "run `onflip login --headed`", and that word "login" made the
  // fatal test swallow it, so the one error that most wants a retry was the
  // one error that never got it. The user's manual resend always worked,
  // which is precisely what the retry should have been.
  if (/could not be entered into the ChatGPT composer/i.test(m)) {
    return { kind: "retry", seconds: 0, reason: m };
  }

  if (/log ?in|signed out|Cloudflare|Interrupted/i.test(m)) {
    return { kind: "fatal", seconds: 0, reason: m };
  }

  // The refusal to send during a cooldown. Nothing was sent, and nothing
  // will be until the cooldown ends — retrying it only spent six seconds
  // on two more refusals before the turn ended anyway.
  if (COOLING_DOWN.test(m)) {
    return { kind: "fatal", seconds: 0, reason: m };
  }

  return { kind: "retry", seconds: 0, reason: m };
}

/**
 * Seconds a `Retry-After` header asks for, or null when it names none.
 *
 * The header is either a number of seconds or an HTTP date. Honouring it is
 * the difference between a cooldown the server set and one OnFlip guessed:
 * every 429 used to cool down for a flat five minutes (three, from the page's
 * notice), whatever the server had said. Every driver reads it through here.
 */
export function parseRetryAfter(value: string | undefined | null, now = Date.now()): number | null {
  const raw = (value ?? "").trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw)) {
    const seconds = Number(raw);
    return Number.isFinite(seconds) && seconds <= (8.64e15 - now) / 1000 ? seconds : null;
  }
  const at = Date.parse(raw);
  if (!Number.isFinite(at)) return null;
  return Math.max(0, Math.ceil((at - now) / 1000));
}

/**
 * Is this failure a rate throttle — something that passes by itself —
 * rather than a refusal a person has to clear?
 *
 * The difference decides whether OnFlip may carry on by itself when the
 * cooldown ends. A throttle may: waiting is the whole remedy — Qwen's risk
 * hold ("overcrowded, please try again later") is one, measured lifting by
 * itself. An abuse flag or a 403 challenge may not: another automatic send
 * is exactly what it is watching for, and a person has to clear it.
 */
export function isThrottle(message: string, code?: FailureCode): boolean {
  if (code) return code === "throttled";
  return /HTTP 429|too many requests|rate.?limit/i.test(message || "") && !/unusual activity/i.test(message || "");
}

/**
 * Seconds until a clock time the service names — "until usage resets at
 * 3:42 PM" — or null when it names none.
 *
 * ChatGPT states a usage limit's end as a time of day rather than a length,
 * and in the page's local time, which is this machine's: the page runs here.
 * A time already past today is tomorrow's.
 */
export function secondsUntilClock(text: string, now: Date = new Date()): number | null {
  const m = /(?:at|after|until)\s+(\d{1,2}):(\d{2})\s*([AaPp]\.?\s?[Mm]\.?)?/.exec(text || "");
  if (!m) return null;
  let hours = Number(m[1]);
  const minutes = Number(m[2]);
  if (minutes > 59 || hours > 23) return null;
  const meridiem = m[3]?.replace(/[^apAP]/g, "").toLowerCase();
  if (meridiem) {
    if (hours < 1 || hours > 12) return null;
    if (meridiem === "p" && hours !== 12) hours += 12;
    if (meridiem === "a" && hours === 12) hours = 0;
  }
  const target = new Date(now.getTime());
  target.setHours(hours, minutes, 0, 0);
  if (target.getTime() <= now.getTime()) target.setDate(target.getDate() + 1);
  return Math.ceil((target.getTime() - now.getTime()) / 1000);
}

/** `assertNotCoolingDown`'s refusal, whichever service it names. */
const COOLING_DOWN = /Waiting out an? .{1,24} cooldown/i;

/**
 * Seconds a service's own words say to wait, or null when they name no time.
 *
 * DeepSeek and Qwen state their limits in the page, not in a header: Qwen's
 * daily cap reads "Вы достигли дневного лимита использования. Пожалуйста,
 * подождите 4 часов" in Russian and "please wait 4 hours" in English. That
 * sentence was shown and then ignored — the cooldown behind it was the flat
 * five-minute default, so the next send went back into a limit that had
 * hours left to run. English, Russian and Chinese, the languages the
 * services' own pages were read in; the first number with a unit wins.
 */
export function statedWaitSeconds(text: string): number | null {
  if (!text) return null;
  const units: [RegExp, number][] = [
    [/(\d{1,3})\s*(?:hours?|hrs?\b|час\S*|个?小时|個?小時)/i, 3600],
    [/(\d{1,4})\s*(?:minutes?|mins?\b|минут\S*|分钟|分鐘)/i, 60],
    [/(\d{1,5})\s*(?:seconds?|secs?\b|секунд\S*|秒)/i, 1],
  ];
  for (const [pattern, unit] of units) {
    const m = pattern.exec(text);
    if (!m) continue;
    const n = Number(m[1]);
    if (n > 0) return n * unit;
  }
  return null;
}

/**
 * Would one more turn get this session moving again?
 *
 * A long run ends in a red error often enough to be worth a button: the
 * conversation the turn was using stops answering — signed out, not found,
 * a composer that will not take another message — and the turn dies with
 * the transcript perfectly intact. Typing "continue" fixes it, every time,
 * because the next turn opens a fresh conversation and re-sends the
 * transcript into it. The chat was lost; the work never was.
 *
 * So the question is not which failures look recoverable but which ones
 * are made worse by trying. Two: a cooldown, where another request is the
 * one thing that deepens the block, and a stop the user asked for, where
 * resuming would undo their decision. Everything else is worth the turn.
 */
export function isResumableFailure(message: string, code?: FailureCode): boolean {
  const m = message || "";
  if (code === "interrupted") return false;
  // A session that is simply gone is not resumed by sending again: every
  // attempt opens another chat against an account that will refuse it, which
  // is the loop this used to produce — 41 identical re-injections over
  // seventeen minutes on one measured session. Signing in is the only fix,
  // and saying so beats trying.
  if (code === "signed-out") return false;
  // Nor a check only a person can pass.
  if (code === "human-check") return false;
  if (!code && /\bInterrupted\b|\baborted\b/i.test(m)) return false;
  if (COOLING_DOWN.test(m)) return false;
  return classifyFailure(m, code).kind !== "cooldown";
}
/**
 * Is this ChatGPT talking, rather than the model answering?
 *
 * Image moderation, rate limits and error pages all come back through the same
 * channel as a reply, and they are not replies. This lives here rather than in
 * the agent loop because the transport has to know first: a thread that
 * answered "Something went wrong" never received what was sent, and marking
 * that payload as delivered is what turns a transient error into a session
 * that has permanently lost its system prompt.
 *
 * Gated on a short reply, because a long answer quoting one of these phrases
 * is discussing it, not being it.
 */
export function serviceMessage(text: string): string | null {
  const t = (text ?? "").trim();
  if (!t || t.length > 400) return null;
  // A reply carrying a block is the model answering, whatever its words:
  // ChatGPT's own notices never contain one. Without this a short, correct
  // `done` — "Added rate limiting to the login route" — was taken for a
  // throttle, thrown away, and a five-minute cooldown saved to config; and
  // "There was an error in the import path; fixing it" beside its edit was
  // read as an error page and the whole transcript replayed.
  if (/^\s*(`{3,}|~{3,})\s*onflip|<onflip:tool>|^\s*tool\s*:\s*\w/im.test(t)) return null;

  // Not moderation but the same channel: ChatGPT declining a capability of
  // its own, which reads as the agent giving up on the task it was asked to
  // do. Seen in the field as "image creation is temporarily unavailable"
  // mid-way through building a page that wanted a banner.
  if (/image (creation|generation) is (currently |temporarily )?unavailable/i.test(t)) {
    return "That was ChatGPT declining to generate an image, not OnFlip refusing the task. OnFlip has no image tool — ask for SVG or CSS instead and the agent can write it directly into your files.";
  }
  // "our content policy" is ChatGPT's voice; a reply about someone's own
  // app's content policy says "your" or names it.
  if (/image we created may violate|our content polic/i.test(t)) {
    return "That message came from ChatGPT's image moderation, not from OnFlip — the picture was generated and then blocked. Rewording the prompt usually clears it; brand and game names are a common trigger. OnFlip has no image tool, so a generated image stays in the web chat rather than being saved to your project.";
  }
  // ChatGPT's own wording only. A bare "rate limit" or "usage limit" matched
  // any short answer about rate limiting, which is ordinary work.
  if (
    /you'?ve (reached|hit) (your|the|our) .{0,40}(limit|cap)\b|\btoo many requests\b|\busage cap\b|\brate limit (reached|exceeded)\b/i.test(
      t
    )
  ) {
    return "ChatGPT is rate-limiting this account, so that was its message rather than an answer. Waiting, or switching model with /model, is what clears it.";
  }
  // One short line, the shape of the page's own error — not the opening of
  // an answer that happens to start by describing an error.
  if (t.length <= 240 && !t.includes("\n") && /^(something went wrong|an error occurred|there was an error)\b/i.test(t)) {
    return "ChatGPT returned an error page instead of a reply, so nothing of what OnFlip sent reached the model. This is usually an oversized message — /compact shrinks the conversation, and /new starts a fresh one.";
  }
  // The backend's own failure pages, arriving as a one-line "reply". Live:
  // "Internal Server Error", 21 characters, accepted as the model's answer
  // to a protocol correction — so the correction was marked delivered, the
  // turn ended on the error text, and nothing was built. A short reply that
  // *is* an HTTP status phrase is never an answer. Worded without any of
  // the words `classifyFailure` treats as fatal or as a throttle, because
  // it reads this text: the one thing to do about a 5xx is send again.
  if (
    t.length <= 160 &&
    /^(?:\d{3}\s+)?(internal server error|bad gateway|service unavailable|gateway time-?out|request time-?out|server error)\b/i.test(
      t
    )
  ) {
    return `ChatGPT's server answered with "${t.slice(0, 40)}" instead of a reply, so the message never reached the model. Sending it again.`;
  }
  if (
    /^(hmm+[.…]* ?something seems to have gone wrong|oops[,!.]? (an error|something)|error in message stream|network error|conversation not found)\b/i.test(
      t
    )
  ) {
    return `ChatGPT's page reported "${t.slice(0, 60)}" instead of a reply, so the message never reached the model. Sending it again.`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// the cooldown itself
// ---------------------------------------------------------------------------

/** Persisted, so a restart cannot walk straight back into the block. */
export function startCooldown(seconds: number, reason: string, passesByItself = false): void {
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > (8.64e15 - Date.now()) / 1000) return;
  const until = Date.now() + seconds * 1_000;
  let extended = false;
  updateConfig((config) => {
    if (until <= (config.cooldownUntil ?? 0)) return;
    extended = true;
    return { cooldownUntil: until, cooldownPassesByItself: passesByItself || undefined };
  });
  if (!extended) return;
  logger.warn("transport", "cooldown started", { seconds, until, reason, passesByItself });
}

/**
 * Is the cooldown running now a throttle, which passes by itself?
 *
 * Kept with the cooldown, because the refusal to send during one says
 * nothing about why it began. Live on Qwen: a risk hold ended the turn and
 * OnFlip promised to carry on in ten minutes; the next message typed was
 * refused like any send during a cooldown, and since typing cancels the
 * pending resume and a refusal is no throttle, nothing ever carried on — the
 * promise broken by the person doing the obvious thing.
 */
export function cooldownPassesByItself(): boolean {
  return cooldownRemainingMs() > 0 && loadConfig().cooldownPassesByItself === true;
}

export function cooldownRemainingMs(): number {
  const until = loadConfig().cooldownUntil ?? 0;
  return Math.max(0, until - Date.now());
}

export function clearCooldown(): void {
  const config = loadConfig();
  if (config.cooldownUntil || config.cooldownPassesByItself) {
    saveConfig({ cooldownUntil: undefined, cooldownPassesByItself: undefined });
  }
}

export function describeWait(ms: number): string {
  const seconds = Math.ceil(ms / 1000);
  if (seconds < 90) return `${seconds}s`;
  return `${Math.ceil(seconds / 60)} minutes`;
}

// ---------------------------------------------------------------------------
// pacing
// ---------------------------------------------------------------------------

/**
 * Smallest gap between two outgoing messages.
 *
 * A tool loop can finish its work in milliseconds and come straight back for
 * the next turn; a person cannot. The floor costs nothing on a turn that took
 * ten seconds to answer and takes the spikiness out of the ones that did not.
 */
const MIN_SEND_GAP_MS = 1_500;
let lastSendAt = 0;

/**
 * Sleep, unless the turn is being stopped.
 *
 * The `abort` listener alone is not enough, and a test caught why: a signal
 * that is *already* aborted will never fire the event, because the event has
 * been and gone. Every pacing wait therefore ran to completion on an
 * interrupted turn — 1.5 seconds for a send, and up to thirty for a paced
 * conversation, spent sleeping on work the user had just cancelled. Checking
 * the flag before arming the listener is the whole fix.
 */
export function sleepUnlessAborted(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", finish, { once: true });
  });
}

export async function paceSend(signal?: AbortSignal, rate?: { limit: number; windowMs: number }): Promise<void> {
  await pace("send", signal, rate);
}

/**
 * Smallest gap between two *new conversations*, which is a different limit.
 *
 * Opening a chat is the expensive request as far as ChatGPT's abuse controls
 * are concerned, and OnFlip opens one far more eagerly than a person would:
 * ten separate places drop the live thread (a refused composer reloads and
 * starts again, a stalled generation starts again, a 401 re-injects and
 * starts again, compaction starts again, an auto-resume starts again), and
 * each of those then opens a chat on the next send. Measured in one session:
 * 32 new chats for 55 replies, and the account was told it was sending too
 * quickly. The message floor above does not help, because the burst is not
 * messages — it is the recovery paths racing each other.
 *
 * So the gap here is wider, and it grows with how many chats have been opened
 * in the last hour. Ten in an hour is already well past anything a person
 * does, and by then a fresh chat waits fifteen seconds — long enough to break
 * a recovery loop, short enough that a real session barely notices.
 */
const MIN_NEW_CHAT_GAP_MS = 3_000;
const NEW_CHAT_WINDOW_MS = 60 * 60_000;
/** Above this many chats in the window, the gap starts climbing. */
const NEW_CHAT_SOFT_LIMIT = 10;
const MAX_NEW_CHAT_GAP_MS = 30_000;

let newChatTimes: number[] = [];

interface PacingState { lastSendAt: number; newChatTimes: number[]; sendTimes: number[] }
let sendTimes: number[] = [];

function pacingFile(): string {
  // All engines driving the same provider share its browser/account traffic.
  return path.join(providerStateDir(), "pacing.json");
}

function readPacing(file: string): PacingState {
  try {
    const state = JSON.parse(fs.readFileSync(file, "utf8"));
    return {
      lastSendAt: Number.isFinite(state.lastSendAt) ? state.lastSendAt : 0,
      newChatTimes: Array.isArray(state.newChatTimes) ? state.newChatTimes.filter(Number.isFinite) : [],
      sendTimes: Array.isArray(state.sendTimes) ? state.sendTimes.filter(Number.isFinite) : [],
    };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    return { lastSendAt: 0, newChatTimes: [], sendTimes: [] };
  }
}

function recentChats(times: number[], now: number): number[] {
  return times.filter((t) => now - t < NEW_CHAT_WINDOW_MS);
}

function gapFor(recent: number): number {
  return Math.min(MAX_NEW_CHAT_GAP_MS, MIN_NEW_CHAT_GAP_MS * (1 + Math.max(0, recent - NEW_CHAT_SOFT_LIMIT)));
}

/** Claim an immediately available slot under the lock; wait outside it. */
async function pace(kind: "send" | "chat", signal?: AbortSignal, rate?: { limit: number; windowMs: number }): Promise<void> {
  while (!signal?.aborted) {
    assertNotCoolingDown();
    const file = pacingFile();
    const claim = (state: PacingState, persist: boolean): number => {
      const now = Date.now();
      state.newChatTimes = recentChats(state.newChatTimes, now);
      state.sendTimes = state.sendTimes.filter((at) => now - at < Math.max(NEW_CHAT_WINDOW_MS, rate?.windowMs ?? 0)).sort((a, b) => a - b);
      const last = kind === "send" ? state.lastSendAt : state.newChatTimes.at(-1) ?? 0;
      const gap = kind === "send" ? MIN_SEND_GAP_MS : gapFor(state.newChatTimes.length);
      let wait = last ? Math.max(0, last + gap - now) : 0;
      if (kind === "send" && rate) {
        const recent = state.sendTimes.filter((at) => now - at < rate.windowMs);
        if (recent.length >= rate.limit) wait = Math.max(wait, recent[recent.length - rate.limit] + rate.windowMs - now);
      }
      if (!wait) {
        if (kind === "send") { state.lastSendAt = now; state.sendTimes.push(now); }
        else state.newChatTimes.push(now);
        if (persist) writeFileAtomically(file, JSON.stringify(state));
      }
      lastSendAt = state.lastSendAt;
      newChatTimes = state.newChatTimes;
      sendTimes = state.sendTimes;
      return wait;
    };
    let wait: number;
    try {
      wait = withFileLockSync(file, () => {
        assertNotCoolingDown();
        return claim(readPacing(file), true);
      });
    } catch (e) {
      // Keep local pacing on a read-only filesystem. Lock contention or a
      // corrupt state must not bypass coordination between running engines.
      if (!["EACCES", "EPERM", "EROFS", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
      wait = claim({ lastSendAt, newChatTimes, sendTimes }, false);
    }
    if (!wait) {
      assertNotCoolingDown();
      return;
    }
    await sleepUnlessAborted(Math.min(wait, 30_000), signal);
  }
}

/** How many conversations have been opened in the trailing hour. */
export function newChatsInWindow(now = Date.now()): number {
  try { newChatTimes = readPacing(pacingFile()).newChatTimes; }
  catch { /* diagnostics can still show local history */ }
  newChatTimes = recentChats(newChatTimes, now);
  return newChatTimes.length;
}

/** The gap a new chat should wait for, given how many came before it. */
export function newChatGapMs(now = Date.now()): number {
  return gapFor(newChatsInWindow(now));
}

/**
 * Wait, if need be, before opening a conversation — and record that one was.
 *
 * The gap slows recovery bursts. A cooldown or an unavailable shared lock
 * still stops the send rather than allowing another engine to bypass it.
 */
export async function paceNewChat(signal?: AbortSignal): Promise<void> {
  await pace("chat", signal);
}

/** For tests, which must not inherit another test's burst history. */
export function __resetPacingForTest(): void {
  newChatTimes = [];
  lastSendAt = 0;
  sendTimes = [];
  const file = pacingFile();
  withFileLockSync(file, () => fs.rmSync(file, { force: true }));
}

/** Throw rather than send while a cooldown is running. */
export function assertNotCoolingDown(): void {
  const remaining = cooldownRemainingMs();
  if (remaining <= 0) return;
  // Named for the service it belongs to: the cooldown is scoped per service,
  // and DeepSeek's and Qwen's transports ask here too now.
  throw new Error(
    `Waiting out a ${providerLabel()} cooldown — ${describeWait(remaining)} left. Sending now would extend it.`
  );
}
