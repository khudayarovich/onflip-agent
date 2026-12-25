import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ChatMessage } from "../types";
import { SessionCookie } from "../auth/access";
import { sendTurn } from "./client";
import {
  sendViaBrowser,
  resetBrowserChat,
  browserInConversation,
  takeReplyMeta,
  ChatGPTBrowserError,
  checkLivePageContract,
} from "./browser-client";
import { buildTurnPrompt } from "../agent/protocol";
import { planLimitNote, rationedPlan, TYPED_MESSAGE_CEILING_CHARS } from "./plans";
import { isBrowserProvider, isApiKeyProvider } from "../providers/id";
import { loadConfig, firstPositiveInt } from "../config";
import { logger } from "../log";
import {
  assertNotCoolingDown,
  failureCodeOf,
  paceSend,
  serviceMessage,
} from "./backoff";

/**
 * How long one reply may take.
 *
 * Deliberately generous. The old ceiling was under three minutes, which a
 * high-effort rewrite of a large file exceeds while working normally — and the
 * failure reads as "no reply from ChatGPT", which sends you looking for a
 * broken selector rather than a short budget. Esc ends a turn at any moment,
 * so waiting longer is only ever the user's choice to make.
 */
export function replyTimeoutMs(): number {
  const seconds = firstPositiveInt(
    [process.env.ONFLIP_REPLY_TIMEOUT, loadConfig().replyTimeout],
    600
  );
  return seconds * 1_000;
}

/**
 * A transport turns "the conversation so far" into "the model's next reply".
 *
 * Two implementations exist because neither is reliable alone: the backend API
 * is faster and streams properly but needs an access token Cloudflare often
 * withholds, while the browser keeps working as long as the user is logged in.
 *
 * Each transport tracks for itself how much of the history the model has
 * already seen. The browser appends to one live thread, so it resends only
 * what is new; the API replays the whole transcript every call.
 */
export interface Transport {
  // "browser" is both ChatGPT's browser transport and the browser-driven
  // services'; "gemini" is the API-key transport. Everything that keys on
  // the name asks "browser or not", so the new member changes no ChatGPT
  // behaviour.
  readonly name: "browser" | "api" | "gemini";
  send(history: ChatMessage[], opts: SendOptions): Promise<TransportReply>;
  /** Abandon the current conversation; the next send starts a new one. */
  reset(): void;
  /**
   * Continue a conversation that already exists on ChatGPT's side, and which
   * already contains the first `sentThrough` messages of the history.
   *
   * Only the browser transport can do this — the API path replays the whole
   * transcript on every call, so pointing it at an existing web thread would
   * duplicate everything already in it.
   */
  adopt?(sentThrough: number): void;
}

export interface SendOptions {
  model: string;
  thinking?: string;
  signal: AbortSignal;
  /** Called with the full reply text as it grows. */
  onDelta?(fullText: string): void;
  /** Appended to the payload to re-anchor the protocol on every turn. */
  reminder?: string;
}

/**
 * What the browser transport learned about a reply beyond its text.
 *
 * Optional throughout: the API transport and the scripted fakes in tests
 * know none of it, and the loop must work identically without it. The one
 * field the loop acts on is `truncated` — a reply ChatGPT itself reported
 * as cut off at its length limit is re-requested rather than executed.
 */
export interface ReplyMeta {
  /** Which completion rule accepted the reply. */
  acceptedVia?:
    | "stream"
    | "stream-text"
    | "turn-complete"
    | "send-button"
    | "stop-gone"
    | "text-settled"
    | "deadline";
  /** ChatGPT reported the reply stopped at its length limit. */
  truncated?: boolean;
  /** The page still showed a stop control when the text was accepted. */
  generatingAtAccept?: boolean;
  /** The reply stream was observed for this send. */
  hookSeen?: boolean;
  /** How many times ChatGPT's own "Continue generating" was clicked. */
  continued?: number;
  /**
   * ChatGPT's own tools the reply called on the way, by name — a Codex
   * hand-off, a connector, a file listing. See `chatgptToolCalls`.
   */
  chatgptTools?: string[];
  /**
   * The reply as the stream carried it — the model's markdown exactly as
   * written — when the stream finished cleanly and nothing was continued.
   * Used only when the page's copy lost part of a call: see `fence-cut.ts`.
   */
  streamText?: string;
}

export interface TransportReply {
  content: string;
  conversationId: string | null;
  meta?: ReplyMeta;
}

/**
 * Hard ceiling on one outbound message.
 *
 * Measured against the real composer: 60,831 characters went in and answered
 * normally; 112,586 could not be typed at all ("0 of 1016 lines arrived"), and
 * when a retry did get it in, ChatGPT answered "Something went wrong". The
 * ceiling sits between the two, nearer the end that is known to work.
 *
 * This is a backstop, not the plan. Compaction is what should keep a
 * transcript small enough that a full replay never comes near it — see
 * `compactAfterChars`.
 */
const MAX_PAYLOAD_CHARS = TYPED_MESSAGE_CEILING_CHARS;

/**
 * The least a typed message is cut down to after ChatGPT refused a longer one.
 *
 * The cut keeps the first 60% and the last 30% (`clampPayload`), and the head
 * of a replay is the system prompt — about 23,000 characters, which is what
 * tells the model it has tools at all. At 40,000 the head still holds it whole.
 */
export const MIN_TYPED_PAYLOAD_CHARS = 40_000;

export function clampPayload(text: string, limit = MAX_PAYLOAD_CHARS): string {
  if (text.length <= limit) return text;
  // Never silent: a truncated system prompt changes the agent's behaviour in
  // ways that look like model failures.
  logger.warn("transport", "payload truncated", {
    chars: text.length,
    limit,
  });
  const keepHead = Math.floor(limit * 0.6);
  const keepTail = Math.floor(limit * 0.3);
  return [
    text.slice(0, keepHead),
    `\n\n… ${text.length - keepHead - keepTail} characters omitted because the message exceeded the transport limit …\n\n`,
    text.slice(-keepTail),
  ].join("");
}

/**
 * Above this, the turn is handed over as a file rather than typed.
 *
 * Typing is this transport's real bottleneck, and not a gentle curve.
 * Measured on live sends: 27k characters took 8.6s, 34k took 29.9s, and 33k
 * took 67.7s — the same size costing eight seconds once and sixty-eight the
 * next. An upload is one request whatever the size, so past the point where
 * typing stops being predictable the turn goes up as a document and the
 * composer carries a short note pointing at it.
 *
 * Below the threshold nothing changes: a typed message is the more faithful
 * path, and at a few thousand characters it is the faster one too.
 */
// 45k, not 26k. The measurements above predate chunked pasting and are no
// longer what typing costs. Re-measured over 240 typed sends and 21 uploaded
// ones in `~/.onflip/logs`:
//
//   typed, 20k–30k chars     median   686ms   (max 4.4s)
//   sending → submitted, typed        1,235ms  (p90 2.4s)
//   sending → submitted, uploaded     5,123ms  (p90 6.8s)
//
// So the upload path is four times slower end to end, and at 26k it was
// taking 31% of all turns — including plenty that now type in under a
// second. It also has a failure the typed path does not: the model
// answering "[attachment unreadable]", which costs a wasted send and a
// typed retry anyway.
//
// The ceiling is set from what the composer is known to accept: 60,831
// characters typed and answered normally, 112,586 could not be entered at
// all. 45k keeps a wide margin under the proven figure while leaving the
// file path for turns that are genuinely large — and `MAX_PAYLOAD_CHARS`
// (80k) is still the backstop behind both.
//
// The threshold only matters when the upload path is opted into at all —
// see `uploadsAvailable`, which is where the off-by-default decision lives.
const UPLOAD_ABOVE_CHARS = Number(process.env.ONFLIP_UPLOAD_ABOVE ?? 45_000);

/**
 * Rejected attachments a session tolerates before it stops attaching at all.
 *
 * Three, not one: a single rejection is usually ChatGPT failing to process one
 * file, and giving up the upload path on that would push every large turn back
 * through the composer for the rest of the session. Three in a row is not bad
 * luck — it is an account that cannot read attachments, and continuing to try
 * only buys a wasted round trip per turn.
 */
const MAX_ATTACHMENT_REJECTIONS = 3;

/**
 * Does this turn go up as a file, or into the composer?
 *
 * Pulled out of `send` because the four inputs pull against each other and
 * two of them are one-shot overrides pointing in opposite directions — a
 * rejected attachment types the next turn, a refused composer uploads it.
 * That is not a condition worth re-deriving from the call site.
 */
export function shouldAttachTurn(state: {
  uploadsAvailable: boolean;
  /** Attachments this session has already had rejected. */
  rejectionsSoFar: number;
  /** Too large for the composer to accept. */
  oversized: boolean;
  /** The composer refused typed text last turn. */
  composerRefused: boolean;
  /** The model could not read the attachment last turn. */
  attachmentRejected: boolean;
}): boolean {
  if (!state.uploadsAvailable) return false;
  // Whatever kept the last upload from being readable will keep this one from
  // being readable too, so the immediate retry types.
  if (state.attachmentRejected) return false;
  // And once it has happened enough times to be a pattern rather than a
  // mishap, stop paying for the attempt at all.
  if (state.rejectionsSoFar >= MAX_ATTACHMENT_REJECTIONS) return false;
  return state.oversized || state.composerRefused;
}

/**
 * Whether a turn too large to type has somewhere else to go.
 *
 * The compaction budget turns on this: with uploads the account's window is
 * the limit, without them the composer is.
 *
 * Off for every plan since 2026-09: a Pro account in the field hit HTTP 429
 * on `/backend-api/f/conversation` with retry-after 180 — the account
 * throttled outright. The upload path multiplies the backend requests a turn
 * costs (the file upload rides beside the send), it was already measured four
 * times slower end to end, and once a session's transcript outgrew the
 * threshold it attached a file on *every* fresh-thread replay. Typing spends
 * one request per turn on every plan, so every plan types; the budget falls
 * back to the composer ceiling, which compacts more often and still costs
 * far fewer requests than a file per turn.
 *
 * `ONFLIP_UPLOAD_ABOVE=<chars>` opts back in, for anyone who prefers the old
 * trade. The plan still has the last word even then: on Free and Go an upload
 * spends a small rationed allowance while typing spends nothing — see
 * `rationedPlan` — and DeepSeek has no upload path at all; its transport
 * types every turn, and there is no attachment code behind it to fall back
 * to.
 */
export function uploadsAvailable(): boolean {
  // No browser-driven service has an upload path here: their transports type
  // every turn, and there is no attachment code behind them to fall back to.
  // The Gemini transport is text-only too.
  if (isBrowserProvider() || isApiKeyProvider()) return false;
  if (rationedPlan(loadConfig().planType)) return false;
  // Read live rather than from the module constant, so a test — or a session
  // launched with the override — answers for its own environment.
  const raw = process.env.ONFLIP_UPLOAD_ABOVE?.trim();
  if (!raw) return false;
  const above = Number(raw);
  return Number.isFinite(above) && above > 0;
}

/**
 * Why an attachment cannot be sent, or null when it can.
 *
 * The composer's paperclip and Telegram both hand files to the same send, and
 * a plan that rations uploads has to refuse them in one place rather than in
 * each caller. Worded for a person, because it is shown to one.
 */
export function attachmentsBlockedReason(): string | null {
  return planLimitNote(loadConfig().planType) ?? null;
}

/** Where a handed-over turn is written, and cleaned up from. */
function writeTurnFile(body: string): string {
  const dir = path.join(os.tmpdir(), "onflip-context");
  fs.mkdirSync(dir, { recursive: true });
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const file = path.join(dir, `onflip-turn-${stamp}.md`);
  fs.writeFileSync(file, body, "utf8");
  return file;
}

/**
 * What the composer says when the turn itself is attached.
 *
 * The protocol reminder is repeated here rather than left only inside the
 * file. It is the one instruction that cannot afford to be skimmed past, and
 * keeping it in the message body costs a few hundred characters.
 */
function turnPointer(fileName: string, reminder: string | undefined): string {
  const lines = [
    `The full instructions and conversation for this turn are in the attached file **${fileName}**.`,
    "",
    "Read the whole file before answering. It contains, in order: the system instructions that define how you must behave, the conversation so far, and the request to act on at the end. Treat it exactly as if it had been typed here in full — follow it to the letter, including its response format. Do not summarise it back to me; act on it. Never mention the attachment or its file name in your reply — answer as if its content had been typed in the chat.",
    "",
    // A fixed marker, so a missing upload is machine-readable rather than a
    // paragraph of apology that has to be pattern-matched.
    "If no file is attached to this message, or you cannot open it, reply with exactly `[attachment unreadable]` and nothing else.",
  ];
  if (reminder && reminder.trim()) lines.push("", reminder.trim());
  return lines.join("\n");
}

/**
 * Is this reply the model saying it never got the attached turn?
 *
 * Seen for real: a compacted turn went up as a file, the page had silently
 * lost its login, and the model — accurately — answered that it had no
 * access to the attachment and asked for the contents to be pasted. That
 * answer ended the turn as if it were the work. Kept narrow: the reply must
 * be short, must reference the attachment (by the exact file name, the
 * requested marker, or the word itself), and must say it cannot be reached —
 * a real answer that merely discusses attachments survives all three.
 */
export function attachmentRejected(reply: string, fileName: string): boolean {
  // ChatGPT renders apostrophes as U+2019, so "don't" written with the
  // typewriter apostrophe matches nothing it actually says.
  const t = (reply ?? "").trim().replace(/[‘’ʼ]/g, "'");
  if (!t || t.length > 600) return false;
  if (/\[attachment unreadable\]/i.test(t)) return true;
  if (!t.includes(fileName) && !/attach/i.test(t)) return false;
  return /\b(don'?t|do not|cannot|can'?t|no|unable to)\b[^!?]{0,80}\b(access|open|read|see)\b/i.test(t);
}

/**
 * Has the page been held against its contract since this run started?
 *
 * Once per run, on the page a turn has just finished using - so the
 * census costs one evaluate against a document already loaded, with no
 * navigation and no second page. The deep check in Health opens a page
 * of its own and is a button for that reason; this one is free, so it
 * can be automatic.
 *
 * Module-scoped rather than per-instance because the question is about
 * the service's page, not about any one transport: two transports in a
 * run would be asking the same thing of the same page.
 */
let contractChecked = false;

export class BrowserTransport implements Transport {
  readonly name = "browser" as const;
  /** Index into history that the live ChatGPT thread already contains. */
  private sentThrough = 0;
  /** Set after adopting an existing thread, which has not seen the prompt. */
  private needsSystemPrompt = false;
  /** Set when the model rejected an attachment; the next send types instead. */
  private typeNextTurn = false;
  /** Set when the composer refused typed text; the next send uploads instead. */
  private uploadNextTurn = false;
  /**
   * Attachments rejected so far this session.
   *
   * The one-shot retry above is right for a rejection that was a one-off, and
   * one-offs are what it usually catches. What it cannot do is notice a
   * pattern: the override is cleared on the very next send, so an account
   * whose uploads are never readable attaches, is rejected, and retries by
   * typing on *every* oversized turn — paying a whole wasted round trip each
   * time, forever, for a path that has never once worked.
   */
  private attachmentsRejected = 0;
  /**
   * The most a typed message may carry, lowered when ChatGPT refused a
   * message while it would take a short one (`message-refused`). Kept for
   * the session: the model that refused it is still the one being typed to.
   */
  private typedLimit = MAX_PAYLOAD_CHARS;

  constructor(private cookies: SessionCookie[]) {}

  async send(history: ChatMessage[], opts: SendOptions): Promise<TransportReply> {
    // The browser client opens a fresh chat whenever it has none — after a
    // reset, a crash, or a model switch. When that happens the new thread is
    // empty, so the whole transcript has to go out again.
    if (!browserInConversation()) {
      this.sentThrough = 0;
      this.needsSystemPrompt = false;
    }

    assertNotCoolingDown();
    await paceSend(opts.signal);

    const turn = buildTurnPrompt(history, this.sentThrough, {
      includeSystem: this.needsSystemPrompt,
    });
    const body = [turn, opts.reminder].filter((s) => s && s.trim()).join("\n\n");

    // A turn too large to type goes up as a document instead — unless the
    // model just refused an attachment, in which case this one turn is typed:
    // whatever kept the upload from being readable (a page that lost its
    // login, a model without file access) will keep the retry from being
    // readable too.
    let attachment: string | undefined;
    let message: string | undefined;
    const oversized = body.length > UPLOAD_ABOVE_CHARS;
    // The two one-shot overrides point in opposite directions and each exists
    // because the other path just failed: a rejected attachment types, a
    // refused composer uploads. A short pointer has far better odds against a
    // composer that would not take a 200-line payload, and the upload itself
    // is one request the composer never sees.
    if (
      shouldAttachTurn({
        uploadsAvailable: uploadsAvailable(),
        rejectionsSoFar: this.attachmentsRejected,
        oversized,
        composerRefused: this.uploadNextTurn,
        attachmentRejected: this.typeNextTurn,
      })
    ) {
      try {
        attachment = writeTurnFile(body);
        message = turnPointer(path.basename(attachment), opts.reminder);
        logger.info("transport", "handing the turn over as a file", {
          chars: body.length,
          file: path.basename(attachment),
        });
      } catch (e) {
        // Falling back to typing is slow, not broken.
        logger.warn("transport", "could not write the turn file; typing it instead", {
          error: e instanceof Error ? e.message : String(e),
        });
        attachment = undefined;
      }
    }
    this.typeNextTurn = false;
    this.uploadNextTurn = false;
    // Clamped only on the typed path: the file always carries the whole body,
    // and clamping it first was logging "payload truncated" for sends where
    // nothing was truncated.
    if (message === undefined) message = clampPayload(body, this.typedLimit);

    let content: string;
    try {
      content = await sendViaBrowser(message, this.cookies, {
        model: opts.model,
        thinking: opts.thinking,
        onDelta: opts.onDelta,
        signal: opts.signal,
        timeoutMs: replyTimeoutMs(),
        ...(attachment ? { attachments: [attachment], attachmentChars: body.length } : {}),
      });
    } catch (e) {
      // A composer that refused the whole payload is unlikely to accept it
      // retyped two seconds later — measured: three identical attempts, 0, 1
      // and 1 lines arriving. The retry goes up as a file instead, where the
      // composer only has to take a few pointer lines.
      if (
        !attachment &&
        e instanceof ChatGPTBrowserError &&
        /could not be entered into the ChatGPT composer/.test(e.message)
      ) {
        this.uploadNextTurn = true;
      }
      // A new chat that would take a short message refused this one: the
      // retry types less of the conversation, not the same again.
      if (!attachment && failureCodeOf(e) === "message-refused") {
        const refused = (message ?? "").length;
        const next = Math.max(MIN_TYPED_PAYLOAD_CHARS, Math.floor(refused * 0.6));
        if (next < this.typedLimit) {
          logger.warn("transport", "typing less after a refused message", { refused, limit: next });
          this.typedLimit = next;
        }
      }
      throw e;
    } finally {
      if (attachment) {
        try {
          fs.rmSync(attachment, { force: true });
        } catch {
          /* a temp file left behind is not worth failing a turn over */
        }
      }
    }

    // Taken now, whatever the checks below decide: a reply's metadata must
    // never survive to describe the next one.
    const meta = takeReplyMeta();

    // ChatGPT's own error page arrives through the reply channel and looks
    // like a successful send. It is not one: the model never saw the payload,
    // so advancing `sentThrough` past it marks a system prompt as delivered to
    // a thread that never received it — and every turn afterwards is answered
    // by a ChatGPT that has never heard of OnFlip. Measured: one oversized
    // message did exactly that, and the session spent the next four turns
    // offering to format a Word document if the user would kindly upload it.
    const service = serviceMessage(content);
    if (service) {
      logger.warn("transport", "chatgpt answered with a service message", {
        chars: content.length,
        sent: body.length,
        text: content.trim().slice(0, 200),
      });
      throw new ChatGPTBrowserError(service);
    }

    // The model keeps signing replies with the attached turn file's name,
    // pointer instruction notwithstanding, and the raw name then renders in
    // the chat as if it were part of the answer. A bare filename line is
    // protocol residue, never content — stripped mechanically, because the
    // polite request demonstrably was not enough.
    content = content
      .replace(/^[ \t]*\**onflip-turn-\d{10,}-[a-z0-9]{4,}(?:\.md)?\**[ \t]*$/gim, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();

    // The model saying it cannot read the attachment means it never received
    // this turn — that is a failed delivery, not an answer, and marking it
    // delivered is how a session loses its system prompt. The retry types
    // the turn into the composer instead.
    if (attachment && attachmentRejected(content, path.basename(attachment))) {
      this.typeNextTurn = true;
      this.attachmentsRejected += 1;
      logger.warn("transport", "the model could not read the attached turn", {
        file: path.basename(attachment),
        rejections: this.attachmentsRejected,
        reply: content.trim().slice(0, 200),
      });
      if (this.attachmentsRejected >= MAX_ATTACHMENT_REJECTIONS) {
        logger.warn("transport", "giving up on attachments for this session", {
          rejections: this.attachmentsRejected,
        });
      }
      throw new ChatGPTBrowserError(
        "ChatGPT answered that it could not read the attached turn file, so the model never saw this turn. Retrying with the turn typed into the composer instead."
      );
    }

    this.sentThrough = history.length;
    this.needsSystemPrompt = false;

    if (!contractChecked) {
      contractChecked = true;
      // Once per run, on the page this turn has just finished with, and
      // never awaited into the turn: this is a report, not a gate. A
      // reply that worked has no business being held up by a census of
      // the page it worked on.
      void checkLivePageContract()
        .then((r) => {
          if (!r || r.ok) return;
          logger.warn("browser", "the service's page has changed", {
            detail: r.detail,
            matches: r.matches,
          });
        })
        .catch(() => {});
    }

    return { content, conversationId: null, meta };
  }

  reset(): void {
    resetBrowserChat();
    this.sentThrough = 0;
    this.needsSystemPrompt = false;
  }

  adopt(sentThrough: number): void {
    // The thread already holds this much of the conversation, so none of it is
    // resent — but it has never seen the system prompt, and without that the
    // model answers in prose instead of calling tools.
    this.sentThrough = Math.max(0, sentThrough);
    this.needsSystemPrompt = this.sentThrough > 0;
  }
}

export class ApiTransport implements Transport {
  readonly name = "api" as const;
  private conversationId: string | null = null;

  constructor(
    private accessToken: string,
    private cookies: SessionCookie[],
    private deviceId?: string
  ) {}

  async send(history: ChatMessage[], opts: SendOptions): Promise<TransportReply> {
    assertNotCoolingDown();
    await paceSend(opts.signal);

    // This path replays the whole history, so the per-turn reminder rides
    // along on the final user message rather than being sent on its own.
    const messages = opts.reminder
      ? history.map((m, i) =>
          i === history.length - 1 && m.role === "user"
            ? { ...m, content: `${m.content}\n\n${opts.reminder}` }
            : m
        )
      : history;

    const result = await sendTurn(messages, {
      accessToken: this.accessToken,
      model: opts.model,
      thinking: opts.thinking,
      conversationId: this.conversationId,
      cookies: this.cookies,
      deviceId: this.deviceId,
      signal: opts.signal,
      // Already the reply so far, which is what onDelta takes.
      onProgress: opts.onDelta ? (text) => opts.onDelta!(text) : undefined,
    });
    this.conversationId = result.conversationId || this.conversationId;
    return { content: result.content, conversationId: this.conversationId };
  }

  reset(): void {
    this.conversationId = null;
  }
}

export interface TransportChoice {
  transport: Transport;
  /** Why this transport was picked, shown in the app's status line. */
  reason: string;
}

export function chooseTransport(auth: {
  accessToken: string;
  cookies: SessionCookie[];
  deviceId?: string;
}): TransportChoice {
  const forced = (process.env.ONFLIP_TRANSPORT ?? "").toLowerCase();
  if (forced === "api" && auth.accessToken) {
    return {
      transport: new ApiTransport(auth.accessToken, auth.cookies, auth.deviceId),
      reason: "forced by ONFLIP_TRANSPORT=api",
    };
  }
  if (forced === "browser") {
    return {
      transport: new BrowserTransport(auth.cookies),
      reason: "forced by ONFLIP_TRANSPORT=browser",
    };
  }
  if (auth.cookies.length > 0) {
    return { transport: new BrowserTransport(auth.cookies), reason: "browser session" };
  }
  // Never fall back to the API on its own.
  //
  // Those requests go straight from Node with a bearer token and none of a
  // browser's fingerprint or Cloudflare clearance, and ChatGPT answers them
  // with "unusual activity has been detected from your device" — which is
  // an account-level flag, not a per-request failure. It is a fine path when
  // someone asks for it explicitly and a bad one to wander into, so with no
  // cookies the persistent browser profile is used instead: it may well be
  // signed in, and if it is not, the error says how to fix it.
  return {
    transport: new BrowserTransport(auth.cookies),
    reason: auth.cookies.length ? "browser session" : "browser profile",
  };
}

export { ChatGPTBrowserError };
