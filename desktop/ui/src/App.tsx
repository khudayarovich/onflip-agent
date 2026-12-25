import React, { useCallback, useEffect, useRef, useState } from "react";
import type {
  ApprovalDecisionDTO,
  ApprovalRequestDTO,
  ChatItem,
  ConnectState,
  EngineStatus,
  ModelDTO,
  RecentProjectDTO,
  SessionSummaryDTO,
  ThinkingLevel,
  TodoItemDTO,
  ToolResultDTO,
} from "../../shared/protocol";
import { api } from "./api";
import { Titlebar } from "./components/Titlebar";
import { Sidebar } from "./components/Sidebar";
import { Transcript, StreamingState } from "./components/Transcript";
import { Composer } from "./components/Composer";
import { ApprovalModal } from "./components/ApprovalModal";
import { SettingsModal } from "./components/SettingsModal";
import { DiffModal } from "./components/DiffModal";
import { SessionsModal } from "./components/SessionsModal";
import { ChatsModal } from "./components/ChatsModal";
import { ProjectModal } from "./components/ProjectModal";
import { TodoList } from "./components/ToolCard";
import { TerminalPanel } from "./components/TerminalPanel";
import { BrowserPanel, BrowserFrameDTO } from "./components/BrowserPanel";
import { AboutModal } from "./components/AboutModal";
import { SkillsModal } from "./components/SkillsModal";
import { HealthModal } from "./components/HealthModal";
import { SessionPeekModal } from "./components/SessionPeekModal";
import { SignInModal } from "./components/SignInModal";
import { SchedulesModal } from "./components/SchedulesModal";
import { SubTasksModal } from "./components/SubTasksModal";
import { Modal, baseName } from "./components/common";
import { Lang, LangContext, loadLang, saveLang, translate, useT, StringKey } from "./i18n";
import { ChevronDown, CircleHalf } from "./components/icons";
import { serviceLabel } from "../../shared/providers";
import { WorkspaceHome } from "./components/WorkspaceHome";
import { CommandPalette } from "./components/CommandPalette";
import { ConnectionsModal } from "./components/ConnectionsModal";
import { StudioIcon } from "./components/StudioIcon";
import { ChangesPanel, DockView } from "./components/WorkspaceDock";
import { composing } from "../../shared/escape";

type ModalName =
  | "commands"
  | "connections"
  | "settings"
  | "sessions"
  | "chats"
  | "project"
  | "diff"
  | "about"
  | "skills"
  | "health"
  | "schedules"
  | "subtasks"
  | "signin"
  | null;

interface ConfirmState {
  message: string;
  action: () => void;
  danger?: boolean;
}

const IDLE_STREAM: StreamingState = { active: false, iteration: 0, tail: "" };

// -- top-strip icons (13px strokes, lucide-style) ----------------------------

const stripIconProps = {
  width: 13,
  height: 13,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.9,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  "aria-hidden": true,
};

function TerminalIcon(): React.ReactElement {
  return (
    <svg {...stripIconProps}>
      <polyline points="4 17 10 11 4 5" />
      <line x1="12" y1="19" x2="20" y2="19" />
    </svg>
  );
}

function BrowserIcon(): React.ReactElement {
  return (
    <svg {...stripIconProps}>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M3 9h18" />
      <circle cx="6.5" cy="6.5" r="0.6" fill="currentColor" />
    </svg>
  );
}

function DiffIcon(): React.ReactElement {
  return (
    <svg {...stripIconProps}>
      <path d="M12 4v10" />
      <path d="M7 9h10" />
      <path d="M7 20h10" />
    </svg>
  );
}

function UndoIcon(): React.ReactElement {
  return (
    <svg {...stripIconProps}>
      <path d="M9 14 4 9l5-5" />
      <path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />
    </svg>
  );
}

function ExportIcon(): React.ReactElement {
  return (
    <svg {...stripIconProps}>
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="7 10 12 15 17 10" />
      <line x1="12" y1="15" x2="12" y2="3" />
    </svg>
  );
}

function SearchIcon(): React.ReactElement {
  return (
    <svg {...stripIconProps}>
      <circle cx="11" cy="11" r="7" />
      <line x1="21" y1="21" x2="16.2" y2="16.2" />
    </svg>
  );
}

/** Bytes as megabytes, for a progress line nobody reads twice. */
function mb(bytes: number): string {
  return (bytes / 1048576).toFixed(1);
}

export function App(): React.ReactElement {
  const [status, setStatus] = useState<EngineStatus | null>(null);
  const [connect, setConnect] = useState<ConnectState>("connecting");
  const [connectDetail, setConnectDetail] = useState<string | undefined>();
  const [items, setItems] = useState<ChatItem[]>([]);
  const [streaming, setStreaming] = useState<StreamingState>(IDLE_STREAM);
  const [toolProgress, setToolProgress] = useState<Record<string, string>>({});
  const [todos, setTodos] = useState<TodoItemDTO[]>([]);
  const [sessions, setSessions] = useState<SessionSummaryDTO[]>([]);
  const [projects, setProjects] = useState<RecentProjectDTO[]>([]);
  const [models, setModels] = useState<ModelDTO[]>([]);
  const [approval, setApproval] = useState<{ id: number; request: ApprovalRequestDTO } | null>(null);
  const [modal, setModal] = useState<ModalName>(null);
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  /** A session opened read-only while a turn runs elsewhere. */
  const [peek, setPeek] = useState<string | null>(null);
  const [engineDown, setEngineDown] = useState(false);
  const [sidebarHidden, setSidebarHidden] = useState(false);
  /** Set while a session/project switch is in flight; drives the spinners. */
  const [loading, setLoading] = useState<{ label: string; sessionId?: string } | null>(null);
  const [turnActive, setTurnActive] = useState(false);
  /** Session whose last turn ended in an error, marked red in the sidebar. */
  const [failedSessionId, setFailedSessionId] = useState<string | null>(null);
  /** Delivery state per user message: did it actually reach ChatGPT? */
  const [deliveries, setDeliveries] = useState<
    Record<string, "pending" | "read" | "sent" | "failed">
  >({});
  /** Text pushed back into the composer by "edit message". */
  /**
   * The services this install can drive, minus the one that is running.
   *
   * Asked for once: the answer only changes when the app restarts, which is
   * exactly what switching does.
   */
  const [otherProviders, setOtherProviders] = useState<{ id: string; label: string }[]>([]);
  useEffect(() => {
    let live = true;
    void window.onflip
      .providerGet?.()
      .then((p) => {
        if (live) setOtherProviders((p.all ?? []).filter((x) => x.id !== p.id));
      })
      .catch(() => {
        /* an older main process: the banner simply offers Sign in */
      });
    return () => {
      live = false;
    };
  }, []);

  const [draft, setDraft] = useState<{ text: string; files?: string[]; nonce: number } | null>(
    null
  );
  /** Sidebar width in px, draggable and remembered. */
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    try {
      const stored = Number(localStorage.getItem("onflip.sidebarWidth"));
      return stored >= 200 && stored <= 520 ? stored : 268;
    } catch {
      return 268;
    }
  });
  /** True mid-drag, to suspend the layout transition. */
  const [resizingSidebar, setResizingSidebar] = useState(false);
  const [terminalOpen, setTerminalOpen] = useState(false);
  /** Terminal panel width in px, draggable and remembered. */
  const [termWidth, setTermWidth] = useState<number>(() => {
    try {
      const stored = Number(localStorage.getItem("onflip.termWidth"));
      return stored >= 280 && stored <= 720 ? stored : 380;
    } catch {
      return 380;
    }
  });
  const [resizingTerm, setResizingTerm] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);

  /**
   * A release newer than this build, once GitHub has been asked.
   *
   * Asked at launch, and again whenever the main process's own timer finds
   * something — a tray app can stay open for days, and a fix is no use
   * sitting in a release nobody revisits. What is *not* repeated is the
   * offer: dismissing is remembered per version, and the timer announces a
   * given version once, because a banner that reappears after being waved
   * away is the fastest way to teach someone to ignore banners.
   */
  const [update, setUpdate] = useState<{ latest: string; current: string; url: string } | null>(
    null
  );
  /**
   * How an install is going, and therefore whether the modal is up.
   *
   * Null until the user asks for one. A download is the one thing here long
   * enough that leaving the window looking idle would read as a hang.
   */
  const [updateRun, setUpdateRun] = useState<{
    phase: "downloading" | "installing" | "error";
    percent?: number;
    receivedBytes?: number;
    totalBytes?: number;
    message?: string;
  } | null>(null);

  useEffect(() => {
    // Guarded because this runs unattended on every launch: a renderer
    // newer than its preload would throw here before anything is on screen.
    if (typeof window.onflip.checkUpdate !== "function") return;
    const offer = (info: { available: boolean; latest?: string; current: string; url: string }) => {
      if (!info.available || !info.latest) return;
      if (localStorage.getItem("onflip.update.dismissed") === info.latest) return;
      setUpdate({ latest: info.latest, current: info.current, url: info.url });
    };
    void window.onflip.checkUpdate().then(offer).catch(() => {});
    // And again whenever the main process's own timer finds one, so an app
    // left open for days still hears about a release published today.
    if (typeof window.onflip.onUpdateAvailable !== "function") return;
    return window.onflip.onUpdateAvailable(offer);
  }, []);

  useEffect(() => {
    if (typeof window.onflip.onUpdateProgress !== "function") return;
    return window.onflip.onUpdateProgress((p) => setUpdateRun(p));
  }, []);
  /** Live view of the agent's browser: the last frame it sent, if any. */
  const [browserOpen, setBrowserOpen] = useState(false);
  const [browserFrame, setBrowserFrame] = useState<BrowserFrameDTO | null>(null);
  const [browserWidth, setBrowserWidth] = useState<number>(() => {
    try {
      const stored = Number(localStorage.getItem("onflip.browserWidth"));
      return stored >= 320 && stored <= 900 ? stored : 460;
    } catch {
      return 460;
    }
  });
  const [resizingBrowser, setResizingBrowser] = useState(false);
  const [changesOpen, setChangesOpen] = useState(false);
  const selectDock = (view: DockView) => {
    setBrowserOpen(view === "preview");
    setTerminalOpen(view === "terminal");
    setChangesOpen(view === "changes");
  };

  // Ctrl+F opens in-chat search wherever focus is.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        setSearchOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const [lang, setLang] = useState<Lang>(() => loadLang());
  const [motion, setMotion] = useState(() => {
    try { return localStorage.getItem("onflip.motion") !== "off"; } catch { return true; }
  });
  useEffect(() => {
    document.documentElement.dataset.motion = motion ? "on" : "off";
    try { localStorage.setItem("onflip.motion", motion ? "on" : "off"); } catch { /* cosmetic */ }
  }, [motion]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || composing(event)) return;
      if (event.defaultPrevented || document.querySelector(".modal.approval")) return;
      if (event.key.toLowerCase() === "k") { event.preventDefault(); setModal("commands"); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const [theme, setTheme] = useState<"dark" | "light">(() => {
    try {
      return localStorage.getItem("onflip.theme") === "light" ? "light" : "dark";
    } catch {
      return "dark";
    }
  });

  // Theme is applied at the document root so every var() follows, and the
  // native window chrome is kept in step by the main process.
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem("onflip.theme", theme);
    } catch {
      /* cosmetic */
    }
    void window.onflip.setTheme(theme);
  }, [theme]);

  // System notifications are the main process's, so it is told whether they
  // are wanted and which language to word them in.
  const [notifications, setNotifications] = useState<boolean>(() => {
    try {
      return localStorage.getItem("onflip.notifications") !== "off";
    } catch {
      return true;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem("onflip.notifications", notifications ? "on" : "off");
    } catch {
      /* cosmetic */
    }
    void window.onflip.setPrefs({ notifications, language: lang });
  }, [notifications, lang]);

  useEffect(() => saveLang(lang), [lang]);

  /** When the running turn began, for the timer and the closing duration. */
  const turnStartedAt = useRef<number | null>(null);
  const sessionIdRef = useRef<string>("");
  const sessionTitleRef = useRef<string>("");
  /** Last automatic engine revive, so a crash loop cannot churn restarts. */
  const lastEngineRevive = useRef(0);
  /**
   * The folder this window's engine was in, read at revive time. The exit
   * listener is wired once and sees no later state; without this a crashed
   * engine came back in the main process's default folder — with two
   * windows open, that is the other window's project.
   */
  const statusCwdRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    statusCwdRef.current = status?.cwd;
  }, [status?.cwd]);

  const pushLocal = useCallback((item: ChatItem) => {
    setItems((prev) => [...prev, item]);
  }, []);

  const notify = useCallback(
    (text: string) => pushLocal({ type: "notice", id: crypto.randomUUID(), text }),
    [pushLocal]
  );
  const notifyError = useCallback(
    (text: string) => pushLocal({ type: "error", id: crypto.randomUUID(), text }),
    [pushLocal]
  );

  const refreshLists = useCallback(() => {
    void api.listSessions(60).then(setSessions).catch(() => {});
    void api.recentProjects().then(setProjects).catch(() => {});
  }, []);

  const refreshStatus = useCallback(() => {
    void api.status().then(setStatus).catch(() => {});
  }, []);

  const boot = useCallback(() => {
    setEngineDown(false);
    setConnect("connecting");
    setConnectDetail(undefined);
    api
      .init()
      .then((s) => {
        setStatus(s);
        refreshLists();
        // The model chip renders its label from this list; loaded only when
        // the dropdown first opened, the chip spent every session's first
        // minutes showing the raw slug instead of the model's name.
        void api.listModels().then(setModels).catch(() => {});
      })
      .catch((e: Error) => {
        setConnect("error");
        setConnectDetail(e.message);
        notifyError(`Could not connect: ${e.message}`);
        refreshLists();
      });
  }, [notifyError, refreshLists]);

  // ---- engine event wiring -------------------------------------------------

  useEffect(() => {
    const offEvent = window.onflip.onEvent((event, raw) => {
      const data = raw as never;
      switch (event) {
        case "status": {
          const next = data as EngineStatus;
          setStatus(next);
          // A new session, or a title arriving from ChatGPT, both change what
          // the sidebar should show.
          if (
            next.sessionId !== sessionIdRef.current ||
            next.sessionTitle !== sessionTitleRef.current
          ) {
            sessionIdRef.current = next.sessionId;
            sessionTitleRef.current = next.sessionTitle;
            refreshLists();
          }
          break;
        }
        case "connect": {
          const c = data as { state: ConnectState; detail?: string };
          setConnect(c.state);
          setConnectDetail(c.detail);
          // A first launch used to look like a working app until the first
          // message came back red. The engine knows there is no session
          // before anything is typed, so the offer to sign in is made then.
          // Offered every time the engine reports no session, not once a
          // session: the prompt was shown, dismissed, and then a sign-out
          // left the app with no way in but a red error. The engine says
          // this only at startup and on an explicit sign-out, so this
          // cannot nag — and it never steals a dialog already open.
          if (c.state === "signed-out") {
            setModal((current) => (current === null ? "signin" : current));
          }
          break;
        }
        case "transcript": {
          const t = data as { items: ChatItem[] };
          setItems(t.items);
          setToolProgress({});
          // Replayed messages are history; delivery badges are for live sends.
          setDeliveries({});
          break;
        }
        case "item": {
          const item = data as ChatItem;
          setItems((prev) => [...prev, item]);
          setStreaming((s) => (s.active ? { ...s, tail: "" } : s));
          if (item.type === "user") {
            setDeliveries((prev) => ({ ...prev, [item.id]: "pending" }));
          }
          break;
        }
        case "delivery": {
          const d = data as { id: string; state: "read" | "sent" | "failed" };
          setDeliveries((prev) => {
            // Streaming proves the message was read. Later transport
            // bookkeeping must not regress that fact to sent or failed.
            if (prev[d.id] === "read" && d.state !== "read") return prev;
            return { ...prev, [d.id]: d.state };
          });
          break;
        }
        case "tool-update": {
          const u = data as { id: string; result: ToolResultDTO };
          setItems((prev) =>
            prev.map((item) =>
              item.type === "tool" && item.id === u.id ? { ...item, result: u.result } : item
            )
          );
          setToolProgress((prev) => {
            if (!(u.id in prev)) return prev;
            const next = { ...prev };
            delete next[u.id];
            return next;
          });
          break;
        }
        case "draft": {
          // A message that was typed, sent, and never delivered - handed
          // back into the composer rather than sent again. It survives a
          // provider switch, which relaunches the app, so this is usually
          // the first thing to happen after one.
          const text = (data as { text?: string } | undefined)?.text;
          if (text) setDraft({ text, nonce: Date.now() });
          break;
        }
        case "tool-progress": {
          const p = data as { id: string; chunk: string };
          setToolProgress((prev) => ({
            ...prev,
            [p.id]: `${prev[p.id] ?? ""}${p.chunk}`.slice(-4000),
          }));
          break;
        }
        case "thinking": {
          const t = data as { iteration: number };
          setStreaming((prev) => ({
            active: true,
            iteration: t.iteration,
            tail: "",
            startedAt: prev.startedAt ?? turnStartedAt.current ?? undefined,
          }));
          break;
        }
        case "delta": {
          const d = data as { tail: string };
          setStreaming((s) => (s.active ? { ...s, tail: d.tail, lastDeltaAt: Date.now() } : s));
          break;
        }
        case "turn": {
          const t = data as {
            state: "start" | "end";
            exhausted?: boolean;
            error?: string;
            interrupted?: boolean;
          };
          if (t.state === "start") {
            setTurnActive(true);
            setFailedSessionId(null);
            // The session is persisted at turn start, so the sidebar can show
            // the new card (with its working spinner) right away.
            refreshLists();
            // Animate immediately: compaction and transport retries happen
            // before the first "thinking" event, and a static screen while
            // they run reads as a hang.
            turnStartedAt.current = Date.now();
            setStreaming({ active: true, iteration: 0, tail: "", startedAt: turnStartedAt.current });
          } else {
            setTurnActive(false);
            setStreaming(IDLE_STREAM);
            // A prompt outliving its turn has nobody to answer to: the
            // engine has already moved on, and a decision sent now would
            // name a request id that no longer exists.
            setApproval(null);
            // A turn that ran is worth a mark of how long it took — the
            // running clock disappears with the spinner otherwise.
            if (turnStartedAt.current) {
              const ms = Date.now() - turnStartedAt.current;
              turnStartedAt.current = null;
              // Sub-second turns are noise, not information.
              if (ms >= 1_000) {
                setItems((prev) => [
                  ...prev,
                  {
                    type: "duration",
                    id: crypto.randomUUID(),
                    ms,
                    interrupted: t.interrupted,
                  },
                ]);
              }
            }
            if (t.exhausted && t.error) {
              setItems((prev) => [
                ...prev,
                { type: "error", id: crypto.randomUUID(), text: t.error! },
              ]);
            }
            // Any error ending the turn marks the session's card, so a failed
            // first message is visible in the sidebar instead of vanishing.
            if (t.error) setFailedSessionId(sessionIdRef.current || null);
            // A tool the turn never answered (interrupt, crash) must not keep
            // its working spinner once the turn is over.
            setItems((prev) =>
              prev.map((item) =>
                item.type === "tool" && !item.result
                  ? {
                      ...item,
                      result: {
                        output: "",
                        error: true,
                        title: "interrupted",
                        display: { kind: "none" as const },
                      },
                    }
                  : item
              )
            );
            refreshLists();
          }
          break;
        }
        case "todos": {
          setTodos((data as { items: TodoItemDTO[] }).items);
          break;
        }
        case "approval-cancelled": {
          // The engine withdrew the request (interrupt, crash) before it was
          // answered; the modal must not stay up asking about it.
          setApproval(null);
          break;
        }
        case "browser-frame": {
          const frame = data as BrowserFrameDTO;
          setBrowserFrame(frame);
          // The panel opens itself the first time the agent shows a page —
          // the point of it is not having to know in advance to look.
          if (frame.image) {
            setChangesOpen(false);
            setBrowserOpen(true);
          }
          break;
        }
        case "log":
          // Engine diagnostics; visible in the devtools console only.
          console.debug("[engine]", (data as { line: string }).line);
          break;
      }
    });

    const offApproval = window.onflip.onApproval((id, request) => {
      setApproval({ id, request: request as ApprovalRequestDTO });
    });

    // Answered from Telegram: close the dialog here rather than leaving a
    // prompt on screen that nothing is waiting for any more.
    const offSettled = window.onflip.onApprovalSettled?.((id) => {
      setApproval((current) => (current && current.id === id ? null : current));
    });

    const offExit = window.onflip.onEngineExit(() => {
      setEngineDown(true);
      setConnect("error");
      setTurnActive(false);
      setStreaming(IDLE_STREAM);
      // The process that asked is gone, so is the question.
      setApproval(null);
      // An engine that dies unexpectedly is restarted the way the user would
      // do it — same path as the button below — because "The engine process
      // exited" over a dead session, with the fix one click away, helps
      // nobody. Guarded to once a minute: a crash loop must surface as one,
      // not as a session that silently churns restarts.
      if (Date.now() - lastEngineRevive.current > 60_000) {
        lastEngineRevive.current = Date.now();
        setConnectDetail("The engine stopped — restarting it…");
        void api.restartEngine(statusCwdRef.current).then(() => boot());
      } else {
        setConnectDetail("The engine process exited.");
      }
    });

    boot();
    return () => {
      offEvent();
      offApproval();
      offSettled?.();
      offExit();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---- actions -------------------------------------------------------------

  const guard = useCallback(
    (p: Promise<unknown>) => {
      p.catch((e: Error) => notifyError(e.message));
    },
    [notifyError]
  );

  /**
   * Send a prompt. Returns whether it was taken: the composer clears itself
   * only on a yes, so a message refused here is still there to send once
   * the refusal is dealt with.
   */
  const sendPrompt = useCallback(
    (text: string, attachments?: string[]): boolean => {
      // Nothing can be sent without a session, and the failure it produces
      // explains itself badly. Ask for the sign-in that would fix it.
      if (connect === "signed-out") {
        setModal("signin");
        return false;
      }
      api.send(text, attachments?.length ? attachments : undefined).catch((e: Error) => {
        notifyError(e.message);
        // The composer cleared when it handed the message over. A send the
        // engine refused — "still connecting", most often, in the seconds
        // after launch — never happened, so the words and files go back
        // where they were typed instead of vanishing with the error.
        setDraft({ text, files: attachments, nonce: Date.now() });
      });
      return true;
    },
    [notifyError, connect]
  );

  // One function for the life of `sendPrompt`: a fresh closure on every
  // render would defeat the memoised transcript items that receive it.
  const resumeTurn = useCallback(() => {
    sendPrompt("continue");
  }, [sendPrompt]);
  // The sign-in window is a real browser on OnFlip's own profile, which is
  // where a check only a person can pass has to be passed.
  const openServicePage = useCallback(() => setModal("signin"), []);

  const loadModels = useCallback(() => {
    if (models.length === 0) void api.listModels().then(setModels).catch(() => {});
  }, [models.length]);

  /**
   * Take a user message out of the conversation (with everything after it)
   * and either put it back into the composer or send it again. Editing any
   * message but the last discards later turns, so that asks first.
   */
  /**
   * A queued message, taken back before it is sent.
   *
   * "edit" returns it to the composer — with its files, which is the whole
   * reason the queue carries them — and "delete" drops it. Both go through
   * the same engine call, because both are the message leaving the queue and
   * only the caller differs in what it does with the text.
   */
  const unqueueMessage = useCallback(
    (id: string, mode: "edit" | "delete") => {
      void api
        .unqueue(id)
        .then((taken) => {
          // Null means the running turn finished and took it first; nothing
          // was lost and nothing needs saying.
          if (!taken || mode !== "edit") return;
          setDraft({ text: taken.text, files: taken.attachments, nonce: Date.now() });
        })
        .catch((e: Error) => notifyError(e.message));
    },
    [notifyError]
  );

  const reviseMessage = useCallback(
    (id: string, mode: "edit" | "resend") => {
      const lastUserId = [...items].reverse().find((i) => i.type === "user")?.id;
      const run = () =>
        void api
          .rollback(id)
          .then((r) => {
            refreshLists();
            // The files come back with the words: a resend without them
            // was a different message, and an edit lost them silently.
            if (mode === "edit") setDraft({ text: r.text, files: r.attachments, nonce: Date.now() });
            else sendPrompt(r.text, r.attachments);
          })
          .catch((e: Error) => notifyError(e.message));
      if (id === lastUserId) run();
      else {
        setConfirm({
          message: translate(loadLang(), "editEarlierConfirm"),
          action: run,
          danger: true,
        });
      }
    },
    [items, notifyError, refreshLists, sendPrompt]
  );

  /** Resume a session with visible progress — reattaching a ChatGPT thread can take a while. */
  const resumeSession = useCallback(
    (id: string) => {
      if (loading) return;
      // Switching tears the current session down, which the engine refuses
      // mid-turn — and the refusal used to reach the user as a raw error.
      // While a turn runs, another session's history opens read-only instead.
      if (turnActive || status?.busy) {
        setPeek(id);
        return;
      }
      setLoading({ label: translate(loadLang(), "openingSession"), sessionId: id });
      void api
        .resumeSession(id)
        .catch((e: Error) => notifyError(e.message))
        .finally(() => setLoading(null));
    },
    [loading, notifyError, turnActive, status?.busy]
  );

  const openProject = useCallback(
    (dir: string) => {
      if (loading) return;
      setLoading({ label: translate(loadLang(), "openingProject") });
      void api
        .openProject(dir)
        .catch((e: Error) => notifyError(e.message))
        .finally(() => setLoading(null));
    },
    [loading, notifyError]
  );

  const pickFolder = useCallback(() => {
    void api.pickFolder().then((dir) => {
      if (dir) openProject(dir);
    });
  }, [openProject]);

  // A chat with no folder: the engine gives it a private scratch workspace,
  // and anything it produces comes back as downloads in the transcript.
  const startScratchChat = useCallback(() => {
    if (loading) return;
    setLoading({ label: translate(loadLang(), "openingProject") });
    void api
      .openScratch()
      .catch((e: Error) => notifyError(e.message))
      .finally(() => setLoading(null));
  }, [loading, notifyError]);

  const doUndo = useCallback(() => {
    void api.undoPreview().then((preview) => {
      if (!preview) {
        notify("Nothing to undo.");
        return;
      }
      if (preview.unavailable) {
        notifyError(`Cannot undo ${preview.rel}: its contents were omitted from the saved session. The file was left unchanged.`);
        return;
      }
      setConfirm({
        message: translate(loadLang(), preview.existedBefore ? "undoRevertConfirm" : "undoDeleteConfirm", {
          file: preview.rel,
        }),
        danger: true,
        // The token pins the Undo to the change this dialog names.
        action: () =>
          void api.undo(preview.token).then((r) => {
            if (!r.ok) notifyError(r.message);
          }),
      });
    });
  }, [notify, notifyError]);

  const doExport = useCallback(() => {
    void api
      .exportTranscript()
      .then(async (result) => {
        const saved = await api.saveFile(result.suggestedName, result.markdown);
        if (saved) notify(`Transcript written to ${saved}`);
      })
      .catch((e: Error) => notifyError(e.message));
  }, [notify, notifyError]);

  const runCommand = useCallback(
    (name: string, arg: string) => {
      switch (name) {
        case "/new":
          guard(api.newSession());
          break;
        case "/open":
          if (arg) openProject(arg);
          else pickFolder();
          break;
        case "/cwd":
          if (arg) guard(api.changeCwd(arg));
          else notify(`cwd: ${status?.cwd ?? "unknown"}`);
          break;
        case "/sessions":
          setModal("sessions");
          break;
        case "/chats":
          setModal("chats");
          break;
        case "/project":
          setModal("project");
          break;
        case "/model":
          if (arg) guard(api.setModel(arg));
          else setModal("settings");
          break;
        case "/thinking":
          if (["off", "low", "medium", "high"].includes(arg)) {
            guard(api.setThinking(arg as ThinkingLevel));
          } else if (arg === "default" || arg === "") {
            guard(api.setThinking(null));
          } else {
            notify("Usage: /thinking off | low | medium | high | default");
          }
          break;
        case "/approve":
          if (["read-only", "ask", "auto-edit", "full-auto", "yolo"].includes(arg)) {
            if (arg === "yolo") {
              setConfirm({
                message: translate(loadLang(), "yoloConfirm"),
                danger: true,
                action: () => guard(api.setApproval("yolo")),
              });
            } else {
              guard(api.setApproval(arg as EngineStatus["approvalMode"]));
            }
          } else {
            notify("Usage: /approve read-only | ask | auto-edit | full-auto | yolo");
          }
          break;
        case "/shell":
          if (arg === "on" || arg === "off") guard(api.setShell(arg === "on"));
          else notify("Usage: /shell on | off");
          break;
        case "/compact":
          notify("Compacting the transcript…");
          guard(api.compact());
          break;
        case "/diff":
          setModal("diff");
          break;
        case "/undo":
          doUndo();
          break;
        case "/export":
          doExport();
          break;
        case "/init":
          sendPrompt(
            "If this project has no AGENTS.md, create one; otherwise improve it. Explore the codebase and make AGENTS.md accurately describe the project: what it is, the build/test/lint commands that actually work (verify them), the architecture worth knowing, and the conventions to follow. Keep it concise."
          );
          break;
        case "/settings":
          setModal("settings");
          break;
        default:
          notify(`Unknown command: ${name}`);
      }
    },
    [guard, notify, pickFolder, openProject, doUndo, doExport, sendPrompt, status?.cwd]
  );

  // ---- render --------------------------------------------------------------

  const busy = turnActive || Boolean(status?.busy);
  const shortCwd = status?.scratch
    ? // A scratch workspace's real path is an implementation detail; what the
      // user chose was a chat without a folder, so that is what the strip says.
      translate(lang, "newScratchChat")
    : status
      ? tildify(status.cwd, status.home ?? "")
      : "";

  const t = useCallback(
    (key: StringKey, params?: Record<string, string | number>) => translate(lang, key, params),
    [lang]
  );

  const startSidebarDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    setResizingSidebar(true);
    const clamp = (x: number) => Math.min(520, Math.max(200, x));
    const move = (ev: MouseEvent) => setSidebarWidth(clamp(ev.clientX));
    const up = (ev: MouseEvent) => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      setResizingSidebar(false);
      try {
        localStorage.setItem("onflip.sidebarWidth", String(clamp(ev.clientX)));
      } catch {
        /* cosmetic */
      }
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  const startBrowserDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    setResizingBrowser(true);
    const clamp = (x: number) => Math.min(900, Math.max(320, x));
    // The terminal sits to the right of this panel, so its width is part of
    // the distance from the window edge.
    const offset = terminalOpen ? termWidth : 0;
    const widthAt = (ev: MouseEvent) => clamp(window.innerWidth - ev.clientX - offset);
    const move = (ev: MouseEvent) => setBrowserWidth(widthAt(ev));
    const up = (ev: MouseEvent) => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      setResizingBrowser(false);
      try {
        localStorage.setItem("onflip.browserWidth", String(widthAt(ev)));
      } catch {
        /* cosmetic */
      }
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  const startTermDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    setResizingTerm(true);
    const clamp = (x: number) => Math.min(720, Math.max(280, x));
    const widthAt = (ev: MouseEvent) => clamp(window.innerWidth - ev.clientX);
    const move = (ev: MouseEvent) => setTermWidth(widthAt(ev));
    const up = (ev: MouseEvent) => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      setResizingTerm(false);
      try {
        localStorage.setItem("onflip.termWidth", String(widthAt(ev)));
      } catch {
        /* cosmetic */
      }
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  /**
   * Keep the window from being dragged narrower than its own contents.
   *
   * The old floor was a single number in the main process, and it could not
   * be right: the sidebar and both side panels are resizable, and at their
   * own minimums they already add up to more than it — leaving the chat
   * column nothing at all. Only the renderer knows what is open and how wide
   * it is, so it does the arithmetic and the window follows.
   */
  useEffect(() => {
    const CHAT_MIN = 420;
    const needed =
      (sidebarHidden ? 0 : sidebarWidth) +
      (browserOpen || changesOpen ? browserWidth : 0) +
      (terminalOpen ? termWidth : 0) +
      CHAT_MIN;
    void window.onflip.setMinWidth?.(needed).catch(() => {});
  }, [sidebarHidden, sidebarWidth, browserOpen, changesOpen, browserWidth, terminalOpen, termWidth]);

  const welcome = items.length === 0 && !streaming.active && !loading;

  return (
    <LangContext.Provider value={lang}>
    <div
      className={`app${sidebarHidden ? " sidebar-hidden" : ""}${
        resizingSidebar || resizingTerm || resizingBrowser ? " resizing" : ""
      }${terminalOpen ? " term-open" : ""}${browserOpen ? " browser-open" : ""}${changesOpen ? " review-open" : ""}`}
      style={
        {
          "--sidebar-w": `${sidebarWidth}px`,
          "--term-w": terminalOpen ? `${termWidth}px` : "0px",
          // Content keeps its width even while the column animates shut.
          "--term-cw": `${termWidth}px`,
          "--browser-w": browserOpen || changesOpen ? `${browserWidth}px` : "0px",
          "--browser-cw": `${browserWidth}px`,
        } as React.CSSProperties
      }
    >
      <Titlebar status={status} onToggleSidebar={() => setSidebarHidden((h) => !h)} theme={theme} onToggleTheme={() => setTheme((current) => current === "dark" ? "light" : "dark")} onOpenCommands={() => setModal("commands")} />

      {!sidebarHidden && (
        <div
          className="sidebar-resizer"
          style={{ left: sidebarWidth - 3 }}
          onMouseDown={startSidebarDrag}
          onDoubleClick={() => {
            setSidebarWidth(268);
            try {
              localStorage.setItem("onflip.sidebarWidth", "268");
            } catch {
              /* cosmetic */
            }
          }}
          title="Drag to resize · double-click to reset"
        />
      )}

      <Sidebar
        hidden={sidebarHidden}
        status={status}
        connect={connect}
        connectDetail={connectDetail}
        sessions={sessions}
        projects={projects}
        onNewSession={() => guard(api.newSession())}
        onResumeSession={resumeSession}
        resumingId={loading?.sessionId ?? null}
        switching={loading !== null}
        workingId={turnActive && status ? status.sessionId : null}
        failedId={failedSessionId}
        onDeleteSession={(id) =>
          setConfirm({
            message: t("deleteSessionConfirm"),
            danger: true,
            action: () => void api.deleteSession(id).then(refreshLists).catch(() => {}),
          })
        }
        onOpenProject={openProject}
        onPickFolder={pickFolder}
        onNewScratchChat={startScratchChat}
        onOpenSettings={() => setModal("settings")}
        onOpenAbout={() => setModal("about")}
        onOpenSkills={() => setModal("skills")}
        onOpenHealth={() => setModal("health")}
        onOpenSchedules={() => setModal("schedules")}
        onOpenSubTasks={() => setModal("subtasks")}
        onOpenConnections={() => setModal("connections")}
        onOpenCommands={() => setModal("commands")}
        activeModal={modal}
        onOpenWorkspace={() => setModal("sessions")}
        onSignOut={() =>
          setConfirm({
            message: t("signOutConfirm", {
              service: serviceLabel(status?.provider) ?? t("serviceGeneric"),
            }),
            danger: true,
            action: () => {
              void window.onflip
                .signOut()
                .then((r) => {
                  if (!r.ok && r.reason) notifyError(r.reason);
                  refreshStatus();
                })
                .catch((e: Error) => notifyError(e.message));
            },
          })
        }
        onSignIn={() => setModal("signin")}
      />

      <main className="main">
        {engineDown && (
          <div className="banner-error">
            <span className="grow">The engine process stopped.</span>
            <button
              className="btn"
              onClick={() => {
                void api.restartEngine(status?.cwd).then(() => boot());
              }}
            >
              Restart
            </button>
          </div>
        )}
        {connect === "signed-out" && !engineDown && (
          <div className="banner-error">
            {/* Named for whichever service is answering. It said "ChatGPT" on
                a DeepSeek install and would have said it on a Qwen one: the
                sentence was written when there was only one service to be
                signed out of, and it is the first thing on screen when the
                app cannot send — so it is also the worst place to name the
                wrong account. */}
            <span className="grow">
              Not signed in to {serviceLabel(status?.provider) ?? t("serviceGeneric")} — the agent
              cannot send anything until you do.
            </span>
            <button
              className="btn"
              onClick={() => setModal("signin")}
            >
              Sign in
            </button>
            {/* The other way out, and often the faster one: a session that
                has gone is a reason to use a service that has not. Switching
                relaunches the app — the service is chosen at process start
                and a session cannot move between two of them — so anything
                typed and undelivered is handed back into the composer on the
                way up rather than lost to the restart. */}
            {otherProviders.map((p) => (
              <button
                key={p.id}
                className="btn"
                title={`Switch to ${p.label}. OnFlip restarts, and anything you had unsent comes back.`}
                onClick={() => void window.onflip.providerSet?.(p.id)}
              >
                Use {p.label}
              </button>
            ))}
          </div>
        )}

        <div className="context-strip">
          <StudioIcon name="folder" size={16} />
          <span className="path" title={status?.cwd}>
            {status?.scratch ? t("studioWorkspace") : status ? baseName(status.cwd) : shortCwd}
          </span>
          <span className="context-divider">/</span><span className="context-title">{welcome ? t("studioOverview") : status?.sessionTitle || t("studioWorkspace")}</span>
          {status?.gitBranch && (
            <span className="branch">
              <StudioIcon name="branch" size={13} />{status.gitBranch}
              {status.gitDirty ? " •" : ""}
            </span>
          )}
          <span className="spacer" />
          <button
            className={`strip-btn${terminalOpen ? " badged" : ""}`}
            onClick={() => terminalOpen ? setTerminalOpen(false) : selectDock("terminal")}
            title={t("stripTerminalTip")}
          >
            <TerminalIcon />
            <span className="strip-label">{t("stripTerminal")}</span>
          </button>
          <button
            className={`strip-btn${browserOpen ? " badged" : ""}`}
            onClick={() => browserOpen ? setBrowserOpen(false) : selectDock("preview")}
            title={t("browserTip")}
          >
            <BrowserIcon />
            <span className="strip-label">{t("browserTitle")}</span>
          </button>
          <button
            className={`strip-btn${(status?.snapshotCount ?? 0) > 0 ? " badged" : ""}`}
            onClick={() => changesOpen ? setChangesOpen(false) : selectDock("changes")}
            title={t("stripDiffTip")}
          >
            <DiffIcon />
            <span className="strip-label">{t("stripDiff")}</span>
            {status?.snapshotCount ? (
              <span className="strip-count">({status.snapshotCount})</span>
            ) : null}
          </button>
          <button className="strip-btn" onClick={doUndo} title={t("stripUndoTip")}>
            <UndoIcon />
            <span className="strip-label">{t("stripUndo")}</span>
          </button>
          <button className="strip-btn" onClick={doExport} title={t("stripExportTip")}>
            <ExportIcon />
            <span className="strip-label">{t("stripExport")}</span>
          </button>
          <button
            className={`strip-btn${searchOpen ? " badged" : ""}`}
            onClick={() => setSearchOpen((o) => !o)}
            title={t("stripSearchTip")}
          >
            <SearchIcon />
            <span className="strip-label">{t("stripSearch")}</span>
          </button>
        </div>

        {update && (
          <div className="update-bar">
            <span className="update-text">
              {t("updateAvailable", { version: update.latest, current: update.current })}
            </span>
            <button
              className="update-get"
              onClick={() => {
                // Install in place where the platform has a build for it, and
                // fall back to the release page where it does not — Linux, or
                // an architecture this release skipped. The modal opens on the
                // first progress event rather than optimistically, so a
                // refusal never leaves a dialog with nothing behind it.
                // Falling back is fine; falling back in silence is not. The
                // browser opening where an install was expected reads as the
                // feature not existing, when what actually happened is that a
                // pre-flight check failed - usually the GitHub API, which is
                // rate-limited per address. Say which, then open the page.
                const fallBack = (why?: string) => {
                  notify(why ? t("updateFellBack", { reason: why }) : t("updateFellBackUnknown"));
                  void window.onflip.openRelease(update.url);
                };
                if (typeof window.onflip.startUpdate !== "function") {
                  fallBack();
                  return;
                }
                void window.onflip
                  .startUpdate()
                  .then((r) => {
                    if (!r.started) fallBack(r.reason);
                  })
                  .catch((e: Error) => fallBack(e?.message));
              }}
            >
              {t("updateGet")}
            </button>
            <button
              className="update-dismiss"
              onClick={() => {
                try {
                  localStorage.setItem("onflip.update.dismissed", update.latest);
                } catch {
                  /* cosmetic: the banner is dismissed for this launch regardless */
                }
                setUpdate(null);
              }}
            >
              {t("updateDismiss")}
            </button>
          </div>
        )}

        {/*
          The install, while it happens. Deliberately not dismissable while
          it is working: the app is about to close itself, and a modal the
          user can wave away would leave them wondering whether it did.
          A failure turns it back into something with a way out.
        */}
        {updateRun && (
          <div className="update-modal-backdrop">
            <div className="update-modal">
              {updateRun.phase === "error" ? (
                <>
                  <h2>{t("updateFailedTitle")}</h2>
                  <p className="update-modal-detail">{updateRun.message}</p>
                  <div className="update-modal-actions">
                    <button onClick={() => void window.onflip.openRelease(update?.url ?? "")}>
                      {t("updateOpenPage")}
                    </button>
                    <button className="update-dismiss" onClick={() => setUpdateRun(null)}>
                      {t("close")}
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <h2>
                    {updateRun.phase === "installing"
                      ? t("updateInstalling")
                      : t("updateDownloading", { version: update?.latest ?? "" })}
                  </h2>
                  <div className="update-progress">
                    <div
                      className={`update-progress-fill${
                        updateRun.percent === undefined ? " indeterminate" : ""
                      }`}
                      style={
                        updateRun.percent === undefined
                          ? undefined
                          : { width: `${updateRun.percent}%` }
                      }
                    />
                  </div>
                  <p className="update-modal-detail">
                    {updateRun.phase === "installing"
                      ? t("updateInstallingDetail")
                      : updateRun.totalBytes
                        ? `${mb(updateRun.receivedBytes ?? 0)} / ${mb(updateRun.totalBytes)} MB`
                        : t("updateStarting")}
                  </p>
                </>
              )}
            </div>
          </div>
        )}

        <div className={`conversation-layout${welcome ? " welcome-layout" : ""}`}>
        {loading ? (
          <div className="transcript">
            <div className="content-loading">
              <span className="spinner big" />
              <span>{loading.label}</span>
            </div>
          </div>
        ) : (
          <Transcript
            items={items}
            streaming={streaming}
            queued={status?.queued ?? []}
            toolProgress={toolProgress}
            onSuggest={sendPrompt}
            emptyProject={status ? baseName(status.cwd) : null}
            accountName={status?.account?.name}
            deliveries={deliveries}
            onRevise={busy || engineDown ? undefined : reviseMessage}
            onUnqueue={engineDown ? undefined : unqueueMessage}
            onResume={busy || engineDown ? undefined : resumeTurn}
            onOpenService={busy || engineDown ? undefined : openServicePage}
            onAnswer={busy || engineDown ? undefined : sendPrompt}
            searchOpen={searchOpen}
            onCloseSearch={() => setSearchOpen(false)}
          />
        )}

        <TodoPanel items={todos} />

        <Composer
          status={status}
          busy={busy}
          models={models}
          draft={draft}
          welcome={welcome}
          onPickProject={pickFolder}
          disabled={engineDown || loading !== null}
          onSend={sendPrompt}
          onInterrupt={() => {
            if (busy) guard(api.interrupt());
            else if ((status?.queued.length ?? 0) > 0) guard(api.clearQueue());
          }}
          onCommand={runCommand}
          onNotice={notify}
          onSetModel={(slug) => guard(api.setModel(slug))}
          onSetThinking={(level) => guard(api.setThinking(level))}
          onSetApproval={(mode) => {
            if (mode === "yolo") {
              setConfirm({
                message: t("yoloConfirm"),
                danger: true,
                action: () => guard(api.setApproval("yolo")),
              });
            } else {
              guard(api.setApproval(mode));
            }
          }}
          onLoadModels={loadModels}
        />
        {welcome && <WorkspaceHome projects={projects} sessions={sessions} disabled={engineDown || loading !== null} onDraft={(text) => setDraft({ text, nonce: Date.now() })} onOpenProject={openProject} onResume={resumeSession} onPickFolder={pickFolder} />}
        </div>
        <div className="workspace-status"><span><i className={`conn-dot ${connect}`} />{connect !== "ready" ? t(connect === "connecting" ? "connecting" : connect === "signed-out" ? "signedOut" : "engineError") : busy ? t("studioWorking") : status?.snapshotCount ? t("studioReview") : t("studioReady")}</span><span>{serviceLabel(status?.provider) ?? "OnFlip"}</span><button onClick={() => setModal("commands")}>{t("studioCommandSearch")}<kbd>Ctrl K</kbd></button></div>
      </main>

      {terminalOpen && (
        <div
          className="term-resizer"
          style={{ right: termWidth - 3 }}
          onMouseDown={startTermDrag}
          onDoubleClick={() => {
            setTermWidth(380);
            try {
              localStorage.setItem("onflip.termWidth", "380");
            } catch {
              /* cosmetic */
            }
          }}
          title="Drag to resize · double-click to reset"
        />
      )}

      <TerminalPanel
        open={terminalOpen}
        projectCwd={status?.cwd ?? null}
        onClose={() => setTerminalOpen(false)}
        onSelectDock={selectDock}
      />

      {(browserOpen || changesOpen) && (
        <div
          className="browser-resizer"
          style={{ right: browserWidth + (terminalOpen ? termWidth : 0) - 3 }}
          onMouseDown={startBrowserDrag}
          onDoubleClick={() => {
            setBrowserWidth(460);
            try {
              localStorage.setItem("onflip.browserWidth", "460");
            } catch {
              /* cosmetic */
            }
          }}
          title="Drag to resize · double-click to reset"
        />
      )}

      <BrowserPanel
        open={browserOpen}
        // The docked browser is a native view composited above the page, so
        // nothing drawn in HTML can cover it — it has to be taken off screen
        // by hand while anything is over it.
        // Every dialog, not most of them: the session preview's Switch
        // button sat under the view on common window widths, and the update
        // dialog could be hidden behind it.
        covered={modal !== null || approval !== null || confirm !== null || peek !== null || updateRun !== null}
        frame={browserFrame}
        onClose={() => setBrowserOpen(false)}
        onSelectDock={selectDock}
      />
      {changesOpen && <ChangesPanel sessionId={status?.sessionId} revision={status?.snapshotCount ?? 0} onClose={() => setChangesOpen(false)} onSelect={selectDock} onExpand={() => setModal("diff")} />}

      {approval && (
        <ApprovalModal
          request={approval.request}
          onDecision={(decision: ApprovalDecisionDTO) => {
            window.onflip.respondApproval(approval.id, decision);
            setApproval(null);
          }}
        />
      )}

      {modal === "settings" && (
        <SettingsModal
          status={status}
          onClose={() => setModal(null)}
          onStatusChange={refreshStatus}
          notify={notify}
          theme={theme}
          onSetTheme={setTheme}
          lang={lang}
          onSetLang={setLang}
          notifications={notifications}
          onSetNotifications={setNotifications}
          motion={motion}
          onSetMotion={setMotion}
        />
      )}
      {modal === "connections" && <ConnectionsModal status={status} models={models} connect={connect} onClose={() => setModal(null)} onManage={() => setModal("settings")} />}
      {modal === "commands" && <CommandPalette onClose={() => setModal(null)} actions={[
        { id: "new", label: t("studioNewChat"), icon: "workspace", disabled: busy || engineDown, run: () => guard(api.newSession()) },
        { id: "project", label: t("studioOpenProject"), icon: "folder", disabled: engineDown, run: pickFolder },
        { id: "sessions", label: t("sessions"), icon: "workspace", run: () => setModal("sessions") },
        { id: "search", label: t("stripSearch"), icon: "search", shortcut: "Ctrl F", run: () => setSearchOpen(true) },
        { id: "connections", label: t("studioConnections"), icon: "connections", run: () => setModal("connections") },
        { id: "schedules", label: t("studioAutomations"), icon: "clock", run: () => setModal("schedules") },
        { id: "skills", label: t("studioSkills"), icon: "skills", run: () => setModal("skills") },
        { id: "preview", label: t("studioPreview"), icon: "workspace", run: () => selectDock("preview") },
        { id: "terminal", label: t("stripTerminal"), icon: "code", run: () => selectDock("terminal") },
        { id: "changes", label: t("studioChanges"), icon: "code", run: () => selectDock("changes") },
        { id: "theme", label: t("studioThemeToggle"), icon: theme === "dark" ? "sun" : "moon", run: () => setTheme((current) => current === "dark" ? "light" : "dark") },
        { id: "settings", label: t("settings"), icon: "settings", run: () => setModal("settings") },
      ]} />}
      {modal === "diff" && <DiffModal onClose={() => setModal(null)} />}
      {modal === "about" && <AboutModal status={status} onClose={() => setModal(null)} />}
      {peek && (
        <SessionPeekModal
          id={peek}
          busy={busy}
          onClose={() => setPeek(null)}
          onSwitch={(id) => {
            setPeek(null);
            resumeSession(id);
          }}
        />
      )}

      {modal === "signin" && (
        <SignInModal
          onClose={() => setModal(null)}
          onSignedIn={(source) => {
            setModal(null);
            notify(source ? `Signed in using your ${source} session.` : "Signed in.");
            refreshStatus();
            refreshLists();
            boot();
          }}
        />
      )}

      {modal === "schedules" && (
        <SchedulesModal cwd={status?.cwd ?? null} onClose={() => setModal(null)} />
      )}
      {modal === "subtasks" && (
        <SubTasksModal onClose={() => setModal(null)} />
      )}

      {modal === "health" && <HealthModal onClose={() => setModal(null)} />}

      {modal === "skills" && (
        <SkillsModal
          onClose={() => setModal(null)}
          onUse={(prompt) => setDraft({ text: prompt, nonce: Date.now() })}
        />
      )}

      {modal === "sessions" && (
        <SessionsModal
          currentId={status?.sessionId}
          onClose={() => setModal(null)}
          onResume={resumeSession}
        />
      )}
      {modal === "chats" && (
        <ChatsModal
          status={status}
          onClose={() => setModal(null)}
          onAttached={refreshLists}
          notify={notify}
        />
      )}
      {modal === "project" && (
        <ProjectModal
          status={status}
          onClose={() => setModal(null)}
          onChanged={refreshStatus}
          notify={notify}
        />
      )}

      {confirm && (
        <Modal
          title={t("confirmTitle")}
          onClose={() => setConfirm(null)}
          footer={
            <>
              <button className="btn" onClick={() => setConfirm(null)}>
                {t("cancel")}
              </button>
              <button
                className={`btn ${confirm.danger ? "danger" : "primary"}`}
                onClick={() => {
                  confirm.action();
                  setConfirm(null);
                }}
              >
                {t("confirm")}
              </button>
            </>
          }
        >
          <div style={{ fontSize: "var(--font-size-body)" }}>{confirm.message}</div>
        </Modal>
      )}
    </div>
    </LangContext.Provider>
  );
}

/**
 * A path under the home folder, written with a tilde. The home folder must
 * end at a separator: a bare prefix match turned C:\Users\fashu2\proj into
 * ~2\proj for the user whose home is C:\Users\fashu.
 */
function tildify(cwd: string, home: string): string {
  const root = home.replace(/[\\/]+$/, "");
  if (!root || !cwd.toLowerCase().startsWith(root.toLowerCase())) return cwd;
  const next = cwd[root.length];
  if (next !== undefined && next !== "\\" && next !== "/") return cwd;
  return `~${cwd.slice(root.length)}`;
}

/**
 * The agent's plan, pinned above the composer the way Codex shows its task
 * list. Collapsed it keeps one line — progress plus the step in flight — and
 * it disappears entirely when no plan exists.
 */
function TodoPanel({ items }: { items: TodoItemDTO[] }): React.ReactElement | null {
  const t = useT();
  const [collapsed, setCollapsed] = useState(false);
  const visible = items.filter((t) => t.status !== "cancelled");
  if (visible.length === 0) return null;
  const done = visible.filter((t) => t.status === "completed").length;
  // A plan with nothing left to do is history, not a plan: it stays only
  // while something is still outstanding.
  if (done === visible.length) return null;
  const current = visible.find((t) => t.status === "in_progress");
  const pct = Math.round((done / visible.length) * 100);

  return (
    <div className="todo-panel-wrap">
      <div className="todo-panel">
        <button className="todo-head" onClick={() => setCollapsed(!collapsed)}>
          <span className="todo-caption">{t("plan")}</span>
          <span className="todo-track">
            <span className="todo-fill" style={{ width: `${pct}%` }} />
          </span>
          <span className="todo-counter">
            {done}/{visible.length}
          </span>
          <span className={`chev${collapsed ? "" : " open"}`}>
            <ChevronDown size={13} />
          </span>
        </button>
        {collapsed ? (
          current && (
            <div className="todo-current">
              <span className="current-mark">
                <CircleHalf size={12} />
              </span>
              <span className="current-text">{current.content}</span>
            </div>
          )
        ) : (
          <div className="todo-body">
            <TodoList items={visible} />
          </div>
        )}
      </div>
    </div>
  );
}
