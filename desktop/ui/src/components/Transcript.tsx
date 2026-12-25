import React, { useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ChatItem, QueuedMessage } from "../../../shared/protocol";
import { Markdown } from "../markdown";
import { ToolCard } from "./ToolCard";
import logo from "../assets/logo.svg";
import { LangContext, useT } from "../i18n";
import { SKILL_TOKEN_RE, findSkill, expandSkillToken } from "../../../shared/skills";
import { ArrowRight, Check, ChevronDown, Close, Info, Pencil, Reload, fileGlyph } from "./icons";
import { CopyButton } from "./CopyButton";
import { composing } from "../../../shared/escape";
import { WelcomeIntro } from "./WorkspaceHome";
import { SkillIcon } from "./StudioIcon";

/**
 * One item that cannot be drawn must not take the window with it.
 *
 * React unmounts the whole tree on an uncaught render error, and nothing
 * above the transcript caught one: a tool call the model named `constructor`
 * found `Object` in the icon table, rendered it as a component, and left a
 * blank window. Resuming the session replays the same item, so the window
 * stayed blank on every reopen. The boundary is per item, so the rest of the
 * conversation and the composer stay usable.
 */
export class ItemBoundary extends React.Component<
  { children: React.ReactNode },
  { error: string | null }
> {
  state: { error: string | null } = { error: null };

  static getDerivedStateFromError(e: unknown): { error: string } {
    return { error: e instanceof Error ? e.message : String(e) };
  }

  componentDidCatch(e: unknown): void {
    console.error("a transcript item failed to render", e);
  }

  render(): React.ReactNode {
    return this.state.error === null ? this.props.children : <UnrenderableItem error={this.state.error} />;
  }
}

function UnrenderableItem({ error }: { error: string }): React.ReactElement {
  const t = useT();
  return <div className="msg-error">{t("itemUnrenderable", { error: error.slice(0, 200) })}</div>;
}

export interface StreamingState {
  active: boolean;
  iteration: number;
  tail: string;
  /** When this turn began, for the running timer. */
  startedAt?: number;
  /** When reply text last arrived — the difference between slow and stuck. */
  lastDeltaAt?: number;
}

/**
 * Seconds since `startedAt`, updated once a second while a turn runs.
 *
 * The interval exists only while it is needed: a timer left ticking behind an
 * idle screen re-renders the whole transcript every second for nothing.
 */
function useElapsed(startedAt: number | undefined, active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active || !startedAt) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(id);
  }, [active, startedAt]);
  return startedAt ? Math.max(0, now - startedAt) : 0;
}

/** "8s", "1:04", "1:02:11" — compact enough to sit beside a label. */
export function formatElapsed(ms: number): string {
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
  if (m > 0) return `${m}:${String(sec).padStart(2, "0")}`;
  return `${sec}s`;
}

export type DeliveryState = "pending" | "read" | "sent" | "failed";

export function Transcript({
  items,
  streaming,
  queued,
  toolProgress,
  onSuggest,
  emptyProject,
  accountName,
  deliveries,
  onRevise,
  onResume,
  onOpenService,
  onAnswer,
  onUnqueue,
  searchOpen,
  onCloseSearch,
}: {
  items: ChatItem[];
  streaming: StreamingState;
  queued: QueuedMessage[];
  /** Take a queued message back — into the composer, or away. */
  onUnqueue?: (id: string, mode: "edit" | "delete") => void;
  toolProgress: Record<string, string>;
  onSuggest: (text: string) => void;
  emptyProject: string | null;
  accountName?: string;
  /** Delivery badge per user-message id; absent means no badge. */
  deliveries: Record<string, DeliveryState>;
  /** Edit/resend a user message; undefined while a turn is running. */
  onRevise?: (id: string, mode: "edit" | "resend") => void;
  /** Carry on after a failed turn; undefined while one is running. */
  onResume?: () => void;
  /** Open the service's own page on OnFlip's profile, for a check only a person can pass. */
  onOpenService?: () => void;
  /** Answer the question the agent is waiting on; undefined while a turn runs. */
  onAnswer?: (text: string) => boolean | void;
  /** In-chat search (Ctrl+F / the strip button). */
  searchOpen: boolean;
  onCloseSearch: () => void;
}): React.ReactElement {
  const t = useT();
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [matchCursor, setMatchCursor] = useState(0);
  const [matchCount, setMatchCount] = useState(0);
  /** Live text ranges of every occurrence, in document order. */
  const rangesRef = useRef<Range[]>([]);
  /** The cursor as a ref, for the effect below that must not re-run on it. */
  const cursorRef = useRef(0);
  cursorRef.current = matchCursor;

  useEffect(() => setMatchCursor(0), [query]);
  useEffect(() => {
    if (searchOpen) searchInputRef.current?.focus();
  }, [searchOpen]);

  // Recomputed per item list, not per streamed delta, which leaves `items`
  // alone — the cards it feeds stay memoised through a running turn.
  const questions = useMemo(() => questionState(items), [items]);

  // Word-level highlighting via the CSS Custom Highlight API: every
  // occurrence of the query is painted as a text range — inside markdown,
  // code blocks, tool output — without touching the DOM that React owns.
  useEffect(() => {
    const registry = highlightRegistry();
    registry?.delete("chat-find");
    registry?.delete("chat-find-current");
    rangesRef.current = [];

    const needle = query.trim().toLowerCase();
    const inner = scrollRef.current?.querySelector(".transcript-inner");
    if (!searchOpen || needle.length < 2 || !inner) {
      setMatchCount(0);
      return;
    }

    const ranges: Range[] = [];
    const walker = document.createTreeWalker(inner, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const text = (node.textContent ?? "").toLowerCase();
      let at = text.indexOf(needle);
      while (at >= 0) {
        const range = new Range();
        range.setStart(node, at);
        range.setEnd(node, at + needle.length);
        ranges.push(range);
        at = text.indexOf(needle, at + needle.length);
      }
    }
    rangesRef.current = ranges;
    setMatchCount(ranges.length);
    const Ctor = highlightCtor();
    if (registry && Ctor && ranges.length > 0) {
      registry.set("chat-find", new Ctor(...ranges));
      // This runs on every streaming delta and has just dropped the current
      // paint; the cursor effect below will not re-run for a delta, so the
      // current occurrence is painted again here, without moving the view.
      const current = ranges[Math.min(cursorRef.current, ranges.length - 1)];
      registry.set("chat-find-current", new Ctor(current));
    }
    return () => {
      registry?.delete("chat-find");
      registry?.delete("chat-find-current");
    };
  }, [searchOpen, query, items, streaming.tail]);

  // The current occurrence gets its own stronger paint, and the view centres
  // on it.
  useEffect(() => {
    const registry = highlightRegistry();
    registry?.delete("chat-find-current");
    const ranges = rangesRef.current;
    if (!searchOpen || ranges.length === 0) return;
    const range = ranges[Math.min(matchCursor, ranges.length - 1)];
    const Ctor = highlightCtor();
    if (registry && Ctor) registry.set("chat-find-current", new Ctor(range));
    // Going to a match is leaving the bottom on purpose; the follow-output
    // pin must not pull the view back, now or when the search closes.
    pinnedRef.current = false;
    range.startContainer.parentElement?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [searchOpen, matchCursor, matchCount]);

  const step = (delta: number) => {
    if (matchCount === 0) return;
    setMatchCursor((c) => (c + delta + matchCount) % matchCount);
  };

  const closeSearch = () => {
    setQuery("");
    onCloseSearch();
  };

  // Follow the newest output unless the user has scrolled up to read.
  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !pinnedRef.current) return;
    // While a search has somewhere to go, it owns the scroll position: this
    // effect runs after the one that centres a match, and would win.
    if (searchOpen && matchCount > 0) return;
    // Instant, not the container's smooth default: a smooth scroll fires
    // intermediate onScroll events from above the threshold, which read as
    // the user scrolling up and silently unpinned the view mid-stream.
    el.scrollTo({ top: el.scrollHeight, behavior: "instant" });
  });

  if (items.length === 0 && !streaming.active) {
    return (
      <div className="transcript" ref={scrollRef}>
        <WelcomeIntro accountName={accountName} />
      </div>
    );
  }

  return (
    <div className="transcript" ref={scrollRef} onScroll={onScroll}>
      {searchOpen && (
        <div className="chat-search-anchor">
          <div className="chat-search">
            <input
              ref={searchInputRef}
              value={query}
              placeholder={t("searchPlaceholder")}
              spellCheck={false}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (composing(e)) return;
                if (e.key === "Enter") step(e.shiftKey ? -1 : 1);
                else if (e.key === "Escape") closeSearch();
              }}
            />
            <span className="count">
              {matchCount === 0 ? "0/0" : `${Math.min(matchCursor, matchCount - 1) + 1}/${matchCount}`}
            </span>
            <button title="Previous (Shift+Enter)" onClick={() => step(-1)}>
              <span className="flip">
                <ChevronDown size={13} />
              </span>
            </button>
            <button title="Next (Enter)" onClick={() => step(1)}>
              <ChevronDown size={13} />
            </button>
            <button title="Close (Esc)" onClick={closeSearch}>
              <Close size={13} />
            </button>
          </div>
        </div>
      )}
      <div className="transcript-inner">
        {groupNotices(items).map((entry) => (
          <ItemBoundary key={entry.kind === "notices" ? entry.id : entry.item.id}>
            {entry.kind === "notices" ? (
              <NoticeGroup notices={entry.notices} />
            ) : entry.item.type === "user" ? (
              <UserMessage
                id={entry.item.id}
                text={entry.item.text}
                attachments={entry.item.attachments}
                delivery={deliveries[entry.item.id]}
                onRevise={onRevise}
              />
            ) : (
              <TranscriptItem
                item={entry.item}
                progress={toolProgress[entry.item.id]}
                onResume={onResume}
                onOpenService={onOpenService}
                answered={questions.answers.get(entry.item.id)}
                onAnswer={entry.item.id === questions.open ? onAnswer : undefined}
              />
            )}
          </ItemBoundary>
        ))}
        {streaming.active && (
          <div className="thinking-row">
            <div className="label">
              <span className="spinner" />
              <WorkingLabel streaming={streaming} />
              <RunningTimer startedAt={streaming.startedAt} active={streaming.active} />
            </div>
            {streaming.tail && <div className="tail">{streaming.tail}</div>}
          </div>
        )}
        {queued.length > 0 && (
          <div className="queue-strip">
            {queued.map((q, i) => (
              <div key={q.id} className="queue-chip">
                <span className="n">{t("queuedN", { n: i + 1 })}</span>
                <span className="queue-text">{q.text.length > 90 ? `${q.text.slice(0, 90)}…` : q.text}</span>
                {q.attachments && q.attachments.length > 0 && (
                  <span className="queue-files">{t("queuedFiles", { n: q.attachments.length })}</span>
                )}
                {onUnqueue && (
                  <span className="queue-actions">
                    <button title={t("queueEdit")} onClick={() => onUnqueue(q.id, "edit")}>
                      <Pencil size={14} />
                    </button>
                    <button title={t("queueRemove")} onClick={() => onUnqueue(q.id, "delete")}>
                      <Close size={12} />
                    </button>
                  </span>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// The CSS Custom Highlight API is present in this Chromium but not yet in
// the project's TS lib types, so it is reached through narrow casts.
interface HighlightRegistry {
  set(name: string, highlight: unknown): void;
  delete(name: string): void;
}

function highlightRegistry(): HighlightRegistry | null {
  return (CSS as unknown as { highlights?: HighlightRegistry }).highlights ?? null;
}

function highlightCtor(): (new (...ranges: Range[]) => unknown) | null {
  return (window as unknown as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight ?? null;
}

/**
 * A user message: the bubble, hover actions to edit or resend it, and a
 * delivery badge so "did ChatGPT actually receive this?" is never a guess.
 */
/**
 * One file that went out with a message.
 *
 * Named, iconed by what it is, and a button rather than a label: the thing
 * people want from an attachment they sent an hour ago is to find it again,
 * so a click shows it in Explorer or Finder. It opens the folder with the
 * file selected rather than opening the file itself — the smaller step, and
 * the one that cannot launch something unexpected.
 */
function AttachmentChip({ file }: { file: string }): React.ReactElement {
  const t = useT();
  const name = file.split(/[\\/]/).pop() ?? file;
  const Glyph = fileGlyph(name);
  return (
    <button
      className="attach-chip attach-reveal"
      title={`${file}\n${t("revealInFolder")}`}
      onClick={() => void window.onflip.revealFile(file)}
    >
      <Glyph size={12} />
      <span className="attach-name">{name}</span>
    </button>
  );
}

/** Memoised for the same reason as TranscriptItem. */
const UserMessage = React.memo(function UserMessage({
  id,
  text,
  attachments,
  delivery,
  onRevise,
}: {
  id: string;
  text: string;
  /** Files sent with this message, so it is visible that they were. */
  attachments?: string[];
  delivery?: DeliveryState;
  onRevise?: (id: string, mode: "edit" | "resend") => void;
}): React.ReactElement {
  const t = useT();
  const lang = useContext(LangContext);
  const [skillOpen, setSkillOpen] = useState(false);

  // An @skill tag renders as a link that reveals the full skill content,
  // Codex-style, instead of dumping the whole prompt into the bubble.
  const tokenMatch = SKILL_TOKEN_RE.exec(text);
  const skill = tokenMatch ? findSkill(tokenMatch[1]) : undefined;
  const bubble =
    tokenMatch && skill ? (
      <>
        {text.slice(0, tokenMatch.index)}
        <button className="skill-link" onClick={() => setSkillOpen((v) => !v)}>
          <SkillIcon id={skill.id} size={14} /> {skill.name[lang]}
        </button>
        {text.slice(tokenMatch.index + tokenMatch[0].length)}
      </>
    ) : (
      text
    );

  return (
    <div className="msg-user-wrap">
      {/*
        Above the bubble, the way the composer stacked them before the send.
        Without this a message that carried a screenshot looked exactly like
        one that did not, which is how an attachment that failed to upload
        goes unnoticed — reported that way.
      */}
      {attachments && attachments.length > 0 && (
        <div className="msg-attachments">
          {attachments.map((file) => (
            <AttachmentChip key={file} file={file} />
          ))}
        </div>
      )}
      <div className="msg-user-row">
        {onRevise && (
          <div className="msg-actions">
            {/* Icons, not characters. These were "✎" and "↻" beside a
                stroked SVG, which is three different drawing systems in a
                row of three buttons: the glyphs come from whatever font the
                system falls back to, at their own weights and optical
                sizes, and no amount of CSS makes them agree with each other
                or with the icon next to them. Reported as buttons that were
                too small and mismatched, which is exactly what that is. */}
            <button
              title={t("editTip")}
              aria-label={t("editTip")}
              onClick={() => onRevise(id, "edit")}
            >
              <Pencil size={14} />
            </button>
            <button
              title={t("resendTip")}
              aria-label={t("resendTip")}
              onClick={() => onRevise(id, "resend")}
            >
              <Reload size={14} />
            </button>
            <CopyButton text={text} size={14} label={t("copyMessage")} />
          </div>
        )}
        <div className="msg-user">{bubble}</div>
      </div>
      {skillOpen && skill && (
        <div className="skill-reveal">
          <div className="skill-reveal-head">
            <SkillIcon id={skill.id} size={14} /> {skill.name[lang]}
          </div>
          <pre>{expandSkillToken(text)}</pre>
        </div>
      )}
      {delivery && (
        <div className={`msg-delivery ${delivery}`}>
          {delivery === "pending" ? (
            <>
              <span className="spinner tiny" /> {t("deliverySending")}
            </>
          ) : delivery === "read" ? (
            t("deliveryRead")
          ) : delivery === "sent" ? (
            t("deliveryDelivered")
          ) : (
            t("deliveryFailed")
          )}
        </div>
      )}
    </div>
  );
});

// ---------------------------------------------------------------------------
// notices, folded away
// ---------------------------------------------------------------------------

type Entry =
  | { kind: "item"; item: ChatItem }
  | { kind: "notices"; id: string; notices: Extract<ChatItem, { type: "notice" }>[] };

/**
 * Fold runs of notices into one collapsed strip.
 *
 * Notices are OnFlip talking about its own plumbing — a turn file ChatGPT
 * could not read and is being retried, a reply that arrived without its
 * closing block. Every one of them describes something OnFlip then handled
 * by itself, and none of them is about the user's work. Printed inline in
 * red-flag language between the messages, they read like the app coming
 * apart, and they were the loudest thing on screen during a turn that was
 * in fact going fine.
 *
 * They are not deleted, because when something *is* wrong they are the first
 * place to look. They are one line, folded, and one click from being read.
 */
export function groupNotices(items: ChatItem[]): Entry[] {
  const out: Entry[] = [];
  for (const item of items) {
    if (item.type !== "notice") {
      out.push({ kind: "item", item });
      continue;
    }
    const last = out[out.length - 1];
    // Only a run that is genuinely adjacent is folded together. A notice with
    // a message after it belongs to that moment in the conversation, and
    // gathering the whole session into one strip would lose where they were.
    if (last && last.kind === "notices") last.notices.push(item);
    else out.push({ kind: "notices", id: item.id, notices: [item] });
  }
  return out;
}

function NoticeGroup({
  notices,
}: {
  notices: Extract<ChatItem, { type: "notice" }>[];
}): React.ReactElement {
  const t = useT();
  const [open, setOpen] = useState(false);
  const label =
    notices.length === 1
      ? t("logsNote", { count: notices.length })
      : t("logsNotes", { count: notices.length });

  return (
    <div className={`notice-group${open ? " open" : ""}`}>
      <button className="notice-group-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className="notice-group-icon">
          <Info size={12} />
        </span>
        <span className="notice-group-label">{open ? t("logsHide") : label}</span>
        <span className={`notice-group-chev${open ? " open" : ""}`}>
          <ChevronDown size={12} />
        </span>
      </button>
      {open && (
        <div className="notice-group-body">
          {notices.map((n) => (
            <div key={n.id} className="msg-notice">
              {n.text}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * One item, drawn again only when it changes.
 *
 * Memoised because the transcript renders on every streamed delta of the
 * running turn, and without it every item re-rendered each time — every
 * tool card and its diff, in a session hundreds of items long — to show a
 * few new words at the bottom. It takes its own progress line rather than
 * the whole map, which changes whenever any tool reports.
 */
export const TranscriptItem = React.memo(function TranscriptItem({
  item,
  progress,
  onResume,
  onOpenService,
  answered,
  onAnswer,
}: {
  item: ChatItem;
  progress?: string;
  onResume?: () => void;
  onOpenService?: () => void;
  /** For a question: the message the user answered it with, once there is one. */
  answered?: string;
  /** For the question still waiting, while nothing is running: send an answer. */
  onAnswer?: (text: string) => boolean | void;
}): React.ReactElement | null {
  const t = useT();
  switch (item.type) {
    case "user":
      return <div className="msg-user">{item.text}</div>;
    case "assistant":
      return (
        <div className="msg-assistant has-copy">
          <div className="assistant-identity"><img src={logo} alt="" /><span>OnFlip</span></div>
          <Markdown text={item.text} />
          {/* The whole message, as it was written — Markdown and all, since
              that is what is worth pasting somewhere else. The code blocks
              inside have their own buttons for the narrower case. */}
          <CopyButton text={item.text} className="msg-copy" label={t("copyMessage")} />
        </div>
      );
    case "narration":
      return (
        <div className="msg-narration has-copy">
          <Markdown text={item.text} />
          <CopyButton text={item.text} className="msg-copy" label={t("copyMessage")} />
        </div>
      );
    case "tool":
      return <ToolCard item={item} progress={progress} />;
    case "image":
      return <GeneratedImage dataUrl={item.dataUrl} name={item.name} />;
    case "files":
      return <GeneratedFiles files={item.files} />;
    case "duration":
      return (
        <div className="msg-duration">
          {item.interrupted ? t("workedUntilStopped", { time: formatElapsed(item.ms) })
                            : t("workedFor", { time: formatElapsed(item.ms) })}
        </div>
      );
    case "question":
      return <QuestionCard item={item} answered={answered} onAnswer={onAnswer} />;
    case "notice":
      return <div className="msg-notice">{item.text}</div>;
    case "error":
      return (
        <div className="msg-error">
          <div>{item.text}</div>
          {item.resumable && onResume && (
            <button className="msg-error-resume" onClick={onResume}>
              {t("resumeTurn")}
            </button>
          )}
          {item.openService && onOpenService && (
            <button className="msg-error-resume" onClick={onOpenService}>
              {t("openServicePage")}
            </button>
          )}
        </div>
      );
    default:
      return null;
  }
});

/**
 * What each question was answered with, and which one is still waiting.
 *
 * A question is answered by the message the user sends next. It is open while
 * it is the last thing in the conversation — notices and the turn's duration
 * aside — because anything after it, a message or a tool running on its own
 * resume, means the conversation has moved past it.
 */
export function questionState(items: ChatItem[]): { open: string | null; answers: Map<string, string> } {
  const answers = new Map<string, string>();
  let waiting: string | null = null;
  let last: ChatItem | null = null;
  for (const item of items) {
    if (item.type === "notice" || item.type === "duration") continue;
    last = item;
    if (item.type === "question") {
      waiting = item.id;
      continue;
    }
    if (item.type === "user" && waiting) answers.set(waiting, item.text);
    waiting = null;
  }
  return { open: last?.type === "question" ? last.id : null, answers };
}

/** Did this reply pick that choice? */
function isChoice(label: string, reply: string): boolean {
  return label.trim().toLowerCase() === reply.trim().toLowerCase();
}

/**
 * A question the agent ended its turn on, with its answers to click.
 *
 * Reported: "OnFlip needs your decision" arrived as a paragraph, the options
 * as a bulleted list with nothing to click, and the only way to answer was to
 * retype one. The options are buttons now — the one the agent recommends
 * marked, what each means under it — with a box for an answer of one's own.
 * Picking one is sending it, down the same path as a typed message.
 *
 * Only the question still waiting takes an answer, and only while nothing is
 * running. After that it shows which choice was picked, so a reopened
 * session reads the same as the live one did.
 */
function QuestionCard({
  item,
  answered,
  onAnswer,
}: {
  item: Extract<ChatItem, { type: "question" }>;
  answered?: string;
  onAnswer?: (text: string) => boolean | void;
}): React.ReactElement {
  const t = useT();
  const [sent, setSent] = useState<string | null>(null);
  const [other, setOther] = useState("");
  const choices = item.choices ?? [];
  const reply = sent ?? answered;
  const open = Boolean(onAnswer) && reply === undefined;
  const picked = reply === undefined ? -1 : choices.findIndex((c) => isChoice(c.label, reply));

  const send = (text: string) => {
    const answer = text.trim();
    if (!answer || !onAnswer || !open) return;
    // Taken at once, so a second click cannot send it twice; handed back if
    // nothing was sent (signed out: the sign-in opens instead).
    setSent(answer);
    if (onAnswer(answer) === false) setSent(null);
  };

  // The copy is the question as it would be pasted: its options included.
  const copy = [
    item.text,
    ...choices.map(
      (c) => `- ${c.label}${c.recommended ? ` (${t("questionRecommended")})` : ""}${c.description ? ` — ${c.description}` : ""}`
    ),
  ].join("\n");

  return (
    <div className={`msg-question has-copy${open ? " waiting" : ""}`}>
      <div className="msg-question-label">{t("questionLabel")}</div>
      <Markdown text={item.text} />
      {choices.length > 0 && (
        <div className="question-choices" role="group" aria-label={t("questionLabel")}>
          {choices.map((c, i) => (
            <button
              key={i}
              type="button"
              className={`question-choice${c.recommended ? " recommended" : ""}${i === picked ? " picked" : ""}`}
              disabled={!open}
              aria-pressed={i === picked}
              onClick={() => send(c.label)}
            >
              <span className="question-choice-n">{i === picked ? <Check size={12} /> : i + 1}</span>
              <span className="question-choice-body">
                <span className="question-choice-label">
                  {c.label}
                  {c.recommended && <span className="question-choice-badge">{t("questionRecommended")}</span>}
                </span>
                {c.description && <span className="question-choice-desc">{c.description}</span>}
              </span>
            </button>
          ))}
        </div>
      )}
      {open && (
        <div className="question-other">
          <input
            value={other}
            placeholder={t(choices.length ? "questionOtherPlaceholder" : "questionAnswerPlaceholder")}
            spellCheck
            onChange={(e) => setOther(e.target.value)}
            onKeyDown={(e) => {
              // Enter while an IME candidate is open picks the candidate, not
              // the answer — so this is not a form, whose Enter would submit.
              if (e.key !== "Enter" || e.shiftKey || composing(e)) return;
              e.preventDefault();
              send(other);
            }}
          />
          <button
            type="button"
            disabled={!other.trim()}
            title={t("questionSend")}
            aria-label={t("questionSend")}
            onClick={() => send(other)}
          >
            <ArrowRight size={14} />
          </button>
        </div>
      )}
      <CopyButton text={copy} className="msg-copy" label={t("copyMessage")} />
    </div>
  );
}

/**
 * An image ChatGPT drew, shown in the transcript.
 *
 * It arrives as a data URL rather than a path: the image was rendered on the
 * ChatGPT page and never touched this machine's disk, so saving it is an
 * explicit action rather than something that happens behind the user's back.
 */
function GeneratedImage({ dataUrl, name }: { dataUrl: string; name: string }): React.ReactElement {
  const t = useT();
  const [saved, setSaved] = useState<string | null>(null);
  return (
    <div className="msg-image">
      <img src={dataUrl} alt={name} />
      <div className="msg-image-bar">
        <span className="msg-image-note">{t("imageFromChat")}</span>
        {saved ? (
          <span className="msg-image-saved">{t("imageSaved", { path: saved })}</span>
        ) : (
          <button
            className="msg-image-save"
            onClick={() => {
              void window.onflip.saveImage(dataUrl, name).then((p) => {
                if (p) setSaved(p);
              });
            }}
          >
            {t("imageSave")}
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * Files a folder-less chat produced this turn.
 *
 * They live in the chat's private scratch workspace, which the user never
 * browses — these chips are how the files reach them. Save copies the file
 * where they point it; Open hands it to whatever the system opens it with.
 */
function GeneratedFiles({
  files,
}: {
  files: { name: string; path: string; size: number }[];
}): React.ReactElement {
  const t = useT();
  const [saved, setSaved] = useState<Record<string, string>>({});
  return (
    <div className="msg-files">
      <div className="msg-files-note">{t("filesFromChat")}</div>
      {files.map((f) => (
        <div key={f.path} className="msg-file">
          <span className="msg-file-name" title={f.path}>
            {f.name}
          </span>
          <span className="msg-file-size">{formatSize(f.size)}</span>
          {saved[f.path] ? (
            <span className="msg-image-saved">{t("imageSaved", { path: saved[f.path] })}</span>
          ) : (
            <>
              <button
                className="msg-image-save"
                onClick={() => {
                  void window.onflip.saveArtifact(f.path, f.name.replace(/[\\/]/g, "-")).then((p) => {
                    if (p) setSaved((s) => ({ ...s, [f.path]: p }));
                  });
                }}
              >
                {t("fileSave")}
              </button>
              <button
                className="msg-image-save"
                onClick={() => void window.onflip.openArtifact(f.path)}
              >
                {t("fileOpen")}
              </button>
            </>
          )}
        </div>
      ))}
    </div>
  );
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * The working label, honest about liveness.
 *
 * "Thinking 6:13" over a reply that was streaming slowly read as a hang,
 * and the user asked twice whether it was stuck when tokens were arriving
 * the whole time. While text has landed in the last ten seconds the label
 * says the reply is being written; the moment the stream goes quiet it
 * falls back to the thinking label, so a real stall still looks like one.
 */
/**
 * How long a turn has run, in the three bands the label reacts to.
 *
 * The clock beside the label already counts, but a number is something you
 * have to read and compare against an expectation you may not have. The
 * colour is the part you notice without looking.
 */
export type WorkPace = "normal" | "long" | "very-long";

const LONG_MS = 60_000;
const VERY_LONG_MS = 300_000;

export function paceOf(elapsedMs: number): WorkPace {
  if (elapsedMs >= VERY_LONG_MS) return "very-long";
  if (elapsedMs >= LONG_MS) return "long";
  return "normal";
}

function WorkingLabel({ streaming }: { streaming: StreamingState }): React.ReactElement {
  const t = useT();
  const [, setTick] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => setTick((n) => n + 1), 1_000);
    return () => window.clearInterval(timer);
  }, []);
  const writing =
    streaming.lastDeltaAt !== undefined && Date.now() - streaming.lastDeltaAt < 10_000;
  const pace = paceOf(streaming.startedAt ? Date.now() - streaming.startedAt : 0);

  // Text and colour answer different questions, so they are not read off the
  // same thing. The colour is "has this been going a while", which stays true
  // whether or not tokens are arriving. The text is "what is happening right
  // now", and while a reply is actually streaming that is the honest answer —
  // saying "taking longer than usual" over text visibly landing on screen
  // would be the same lie the writing label was added to stop.
  const text = writing
    ? t("streamWriting")
    : pace === "very-long"
      ? t("streamStillWorking")
      : pace === "long"
        ? t("streamWorkingLonger")
        : streaming.iteration === 0
          ? t("streamWorking")
          : streaming.iteration === 1
            ? t("streamThinking")
            : t("streamStep", { n: streaming.iteration });

  return <span className={`shimmer${pace === "normal" ? "" : " slow"}`}>{text}</span>;
}

/** The clock beside "Working", ticking while the turn runs. */
function RunningTimer({
  startedAt,
  active,
}: {
  startedAt?: number;
  active: boolean;
}): React.ReactElement | null {
  const elapsed = useElapsed(startedAt, active);
  if (!startedAt) return null;
  return <span className="elapsed">{formatElapsed(elapsed)}</span>;
}
