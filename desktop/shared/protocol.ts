/**
 * The wire contract between the three processes of the desktop app:
 *
 *   renderer  ⇄  electron main  ⇄  engine (a plain Node child running the
 *                                   OnFlip core out of ../dist)
 *
 * Everything here must be structured-clone / JSON serialisable — these shapes
 * cross two process boundaries. Pure types only; no runtime imports, so both
 * the tsc build (electron/engine) and the Vite build (renderer) can share it.
 */

export type ApprovalMode = "read-only" | "ask" | "auto-edit" | "full-auto" | "yolo";
export type RuleAction = "allow" | "ask" | "deny";
export type ThinkingLevel = "off" | "low" | "medium" | "high";

// ---------------------------------------------------------------------------
// diffs
// ---------------------------------------------------------------------------

export interface DiffLine {
  kind: "ctx" | "add" | "del" | "gap";
  text: string;
  oldLine?: number;
  newLine?: number;
}

export interface FileDiff {
  path: string;
  /** Path relative to the workspace, forward slashes, for display. */
  rel: string;
  added: number;
  removed: number;
  lines: DiffLine[];
  truncated?: boolean;
  /** Persisted snapshot omitted the contents, so a truthful diff is impossible. */
  unavailable?: boolean;
}

// ---------------------------------------------------------------------------
// transcript items
// ---------------------------------------------------------------------------

export interface TodoItemDTO {
  id: string;
  content: string;
  status: "pending" | "in_progress" | "completed" | "cancelled";
}

export type DisplayPayload =
  | { kind: "text"; lines: string[]; lang?: string }
  | { kind: "diff"; diff: FileDiff }
  | { kind: "todos"; items: TodoItemDTO[] }
  | { kind: "none" };

export interface ToolCallDTO {
  id: string;
  tool: string;
  /** One-line summary of what the call is about (path, command, url). */
  subject: string;
  args: Record<string, unknown>;
}

/**
 * One thing a sub-agent did, for the panel that shows its work.
 *
 * A sub-agent runs in a conversation of its own and its tool calls are kept
 * out of the transcript on purpose - the whole point of handing work to one
 * is that the parent gains a paragraph instead of thirty file listings. But
 * "not in the transcript" turned into "nowhere at all", and there was no way
 * to see what a sub-task had done or was doing. This is the record that was
 * missing: enough to follow the work, in its own place rather than in the
 * conversation.
 */
export interface SubTaskStepDTO {
  tool: string;
  /** The one-line summary the tool card would have shown: a path, a command. */
  subject: string;
  ok: boolean;
}

export interface SubTaskDTO {
  id: string;
  /** What the parent said it was for, in its own words. */
  description: string;
  status: "running" | "done" | "stopped" | "failed";
  startedAt: number;
  endedAt?: number;
  /** Model turns it took, against the budget it was given. */
  steps: number;
  budget: number;
  /** What it did, in order. Capped: this is a summary, not a second log. */
  activity: SubTaskStepDTO[];
  /** What it handed back. Present once it has finished. */
  answer?: string;
  /** Why it stopped early, when it did. */
  stopped?: string;
}

export interface ToolResultDTO {
  title?: string;
  /** Text handed back to the model; the UI shows it collapsed. */
  output: string;
  error?: boolean;
  denied?: boolean;
  display: DisplayPayload;
}

/**
 * One answer a question offers, read out of the model's option line by the
 * engine (`parseChoices`), so the window and Telegram draw the same thing.
 */
export interface QuestionChoice {
  /** What the button says, and what is sent back when it is picked. */
  label: string;
  /** The line under the label, when the option came with one. */
  description?: string;
  /** The option the model said it would pick. */
  recommended?: boolean;
}

export type ChatItem =
  | { type: "user"; id: string; text: string; attachments?: string[] }
  | { type: "assistant"; id: string; text: string }
  /**
   * The agent ended its turn with a question only the user can settle. `text`
   * is the question alone; its answers, when it offered any, are `choices`.
   */
  | { type: "question"; id: string; text: string; choices?: QuestionChoice[] }
  | { type: "narration"; id: string; text: string }
  | { type: "tool"; id: string; call: ToolCallDTO; result?: ToolResultDTO }
  | { type: "image"; id: string; dataUrl: string; name: string }
  /** Files a folder-less chat produced this turn, offered as downloads. */
  | { type: "files"; id: string; files: { name: string; path: string; size: number }[] }
  /** How long a finished turn took, rendered as a quiet line under it. */
  | { type: "duration"; id: string; ms: number; interrupted?: boolean }
  | { type: "notice"; id: string; text: string }
  /**
   * `resumable` marks a failure that one more turn would clear, which the
   * chat renders as a Continue button beside the message. `openService`
   * marks one that waits on a person at the service's own page, and gets a
   * button that opens it on OnFlip's profile.
   */
  | { type: "error"; id: string; text: string; resumable?: boolean; openService?: boolean };

// ---------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------

export interface ModelDTO {
  slug: string;
  label: string;
  description: string;
  discovered?: boolean;
  /** A ChatGPT Work variant regular chat cannot use; pickers hide these. */
  workOnly?: boolean;
}

/**
 * A prompt that sends itself on a schedule.
 *
 * `description` and `nextRunAt` are worked out in the main process rather
 * than the renderer: the cron parser lives there, and a list that computed
 * "next run" per render would drift a second at a time while it was open.
 */
export interface ScheduleDTO {
  id: string;
  prompt: string;
  cron: string;
  /** The expression in words, or the expression itself when it has no plain reading. */
  description: string;
  cwd: string;
  enabled: boolean;
  createdAt: number;
  nextRunAt?: number;
  lastRunAt?: number;
  lastStatus?: "sent" | "queued" | "missed" | "failed";
  lastDetail?: string;
}

export interface SessionSummaryDTO {
  id: string;
  title: string;
  cwd: string;
  model: string;
  updatedAt: number;
  messageCount: number;
}

export interface RecentProjectDTO {
  cwd: string;
  sessions: number;
  updatedAt: number;
  exists: boolean;
}

export interface ChatProjectDTO {
  id: string;
  name: string;
}

export interface RemoteChatDTO {
  id: string;
  title: string;
  updatedAt?: number;
  projectName?: string;
}

/**
 * A message waiting behind the turn that is running.
 *
 * Addressed by id rather than by position: the queue shifts on its own as
 * turns finish, and an index picked when the strip was drawn can name a
 * different message by the time it is clicked — which, for a delete button,
 * means deleting the wrong one.
 */
export interface QueuedMessage {
  id: string;
  text: string;
  /** Files staged with it, so they are visible and survive an edit. */
  attachments?: string[];
}

export interface EngineStatus {
  version: string;
  cwd: string;
  /** True when this is a folder-less chat in a private scratch workspace. */
  scratch?: boolean;
  /** Transcript size in characters, and the size at which compaction fires. */
  contextChars?: number;
  contextBudget?: number;
  /**
   * Where the budget came from, in a few words.
   *
   * The meter showed the number and never where it came from, and a
   * number is only obviously wrong if you know what it should be: a
   * stale plan sized the transcript at 4,000 characters for weeks
   * behind a meter that was working correctly the whole time.
   */
  contextBudgetSource?: string;
  /** The transcript has less room than the instructions ahead of it. */
  contextCrowded?: boolean;
  /**
   * The account is on a plan whose extras are rationed (Free, Go): uploads,
   * reasoning variants and the metered models are all turned off so the run
   * stays on the unlimited path. The UI greys out what it cannot offer.
   */
  planRationed?: boolean;
  /**
   * Which chat service is answering: "chatgpt" or "deepseek".
   *
   * The UI uses it for the things that differ per service rather than per
   * account — the reasoning chip offers a switch on DeepSeek and a dial on
   * ChatGPT, because that is what each one actually has.
   */
  provider?: string;
  /** Heading and body for the card shown on a control the plan rations. */
  planLimitTitle?: string;
  planLimitNote?: string;
  home: string;
  sessionId: string;
  sessionTitle: string;
  /** Set when the session continues a chatgpt.com conversation. */
  chatId?: string;
  model: string;
  thinking?: ThinkingLevel;
  approvalMode: ApprovalMode;
  /**
   * The modes this machine will actually honour.
   *
   * Carried on the status so the window and the phone both draw the same
   * list without either of them re-deriving the rule - a picker offering
   * a mode the engine clamps away is a control that lies.
   */
  approvalModes?: ApprovalMode[];
  shellEnabled: boolean;
  networkEnabled: boolean;
  maxIterations: number;
  transport: string;
  gitBranch?: string;
  gitDirty?: boolean;
  instructionSources: string[];
  chatProject?: ChatProjectDTO;
  cooldownUntil?: number;
  headed: boolean;
  busy: boolean;
  queued: QueuedMessage[];
  snapshotCount: number;
  todoCount: number;
  /**
   * Whether OnFlip currently holds a usable ChatGPT session — the account
   * menu offers signing in or signing out on the strength of this.
   */
  signedIn: boolean;
  /** Who the ChatGPT session belongs to, when it could be identified. */
  account: { name?: string; email?: string } | null;
  /** Requests sent through OnFlip, counted locally per account. */
  usage: { today: number; week: number; month: number; total: number; since: number };
}

export type ConnectState = "connecting" | "ready" | "signed-out" | "error";

/** How far a user message got: accepted by ChatGPT, answered, or neither. */
export type DeliveryState = "sent" | "read" | "failed";

/** A click, key or scroll from the browser panel, replayed on the agent's page. */
export interface BrowserInputDTO {
  kind: "click" | "dblclick" | "contextmenu" | "wheel" | "key" | "text";
  /** Position as a fraction of the frame, 0..1. */
  x?: number;
  y?: number;
  deltaX?: number;
  deltaY?: number;
  /** A Playwright key name, modifiers composed ("Control+a"). */
  key?: string;
  text?: string;
}

export interface BrowserImportResult {
  ok: boolean;
  source?: string;
  reason?: string;
  report?: { browser: string; outcome: string; detail?: string }[];
}

// ---------------------------------------------------------------------------
// approvals (engine → UI request; the UI answers)
// ---------------------------------------------------------------------------

export interface ApprovalRequestDTO {
  kind: "read" | "write" | "command" | "network";
  tool: string;
  subject: string;
  reason: string;
  dangerous: boolean;
  detail?: string[];
  /** Rendered diff for writes, when the engine could compute one. */
  preview?: FileDiff;
  /** What "always allow" would remember, when remembering is possible. */
  /** Short text for the "always allow" control — a promise, not a command. */
  rememberLabel?: string;
  /**
   * Exactly what that grant would cover, when it is worth spelling out.
   *
   * Separate from the label because a remembered command is the whole
   * command now, and putting it inside the button made the button a wall of
   * code. Shown beside the control instead.
   */
  rememberScope?: string;
}

export interface ApprovalDecisionDTO {
  allow: boolean;
  remember?: boolean;
  /** Deny and also stop the whole turn. */
  abort?: boolean;
}

// ---------------------------------------------------------------------------
// events (engine → UI, fire-and-forget)
// ---------------------------------------------------------------------------

export type EngineEvent =
  | { event: "connect"; data: { state: ConnectState; detail?: string } }
  | { event: "status"; data: EngineStatus }
  | { event: "transcript"; data: { items: ChatItem[] } }
  | { event: "item"; data: ChatItem }
  | { event: "tool-update"; data: { id: string; result: ToolResultDTO } }
  | { event: "tool-progress"; data: { id: string; chunk: string } }
  | { event: "thinking"; data: { iteration: number } }
  | { event: "delta"; data: { tail: string } }
  | { event: "delivery"; data: { id: string; state: DeliveryState } }
  /** The turn stopped while a prompt was up; the prompt is void. */
  | { event: "approval-cancelled"; data: Record<string, never> }
  /** Where a browser sign-in has got to. */
  | { event: "sign-in"; data: { state: "waiting" | "verifying" | "downloading" } }
  | {
      event: "turn";
      data: {
        state: "start" | "end";
        interrupted?: boolean;
        exhausted?: boolean;
        iterations?: number;
        error?: string;
      };
    }
  | { event: "todos"; data: { items: TodoItemDTO[] } }
  | {
      event: "browser-frame";
      data: {
        image?: string;
        url?: string;
        title?: string;
        note?: string;
        closed?: boolean;
        live?: boolean;
      };
    }
  | { event: "log"; data: { line: string } };

// ---------------------------------------------------------------------------
// config view for the settings panel
// ---------------------------------------------------------------------------

export interface ConfigView {
  headed: boolean;
  browserHeadless: boolean;
  /** Whether the docked Browser pane and its DevTools port exist at all. */
  embeddedBrowser: boolean;
  /** Whether the agent may hand work to a sub-agent. */
  subAgents: boolean;
  maxIterations: number;
  replyTimeout: number;
  compactAfterChars: number;
  /** True when `compactAfterChars` is the person's own setting rather than automatic. */
  compactAfterCharsOwn?: boolean;
  autoResume: boolean;
  rules: { pattern: string; action: RuleAction }[];
  allowedCommands: string[];
  allowedWriteDirs: string[];
  /**
   * Whether a Gemini API key is stored (config or environment). The key
   * itself never crosses the bridge: the settings panel only needs to know
   * which of "paste one" and "replace it" to say.
   */
  geminiKeySet?: boolean;
}

export interface ExportResult {
  markdown: string;
  suggestedName: string;
}

export interface ToolHealthDTO {
  tool: string;
  calls: number;
  failures: number;
}

/**
 * The app's own run, read back from the log it already keeps.
 *
 * Every field here has been recorded since the first release and read by
 * nobody. One machine's logs held a 21% tool failure rate, `edit` failing
 * half the time and `multi_edit` failing every single time it was called -
 * for weeks, on disk, while the app showed only the one error in front of
 * you. A number nobody looks at is not a measurement.
 */
export interface HealthReportDTO {
  sessions: number;
  from?: string;
  to?: string;
  days: number;
  tools: ToolHealthDTO[];
  totalCalls: number;
  totalFailures: number;
  turnFailures: number;
  retries: number;
  cooldowns: number;
  compactions: number;
  /** Compactions that did not shrink anything - the budget is too small. */
  compactionsThatFailed: number;
  truncations: number;
  budgetExtensions: number;
  /**
   * Times a control OnFlip drives was not on the service's page.
   *
   * The services change their own UI without telling anyone, and the
   * failure is silent by nature: a click that finds nothing does
   * nothing. DeepSeek unified its three modes and OnFlip went on
   * offering all three, each doing nothing, until someone looked.
   */
  pageControlsMissing: number;
  /** Messages actually put into the chat - one request against the account. */
  sends: number;
  /**
   * Characters those messages carried.
   *
   * The number the request-economy work is measured against: a mean that
   * falls means the same work is costing less to say.
   */
  charsSent: number;
  reasons: { tool: string; reason: string; count: number }[];
  logBytes: number;
}

/** Everything the renderer can ask of the engine, by method name. */
export interface EngineMethods {
  init: { params: Record<string, never>; result: EngineStatus };
  send: {
    params: {
      text: string;
      attachments?: string[];
      /**
       * Where the request came from. Absent means the desktop window.
       *
       * It changes what a finished answer should look like: "send me the
       * report" from the app means write the file and show it in the
       * transcript, and the same words from a phone mean put the file in the
       * chat, because a path on this machine is not something the person
       * asking can open.
       */
      origin?: "telegram";
    };
    result: { queued: boolean };
  };
  /** Take one message back out of the queue; its text comes back to be edited. */
  unqueue: {
    params: { id: string };
    result: { text: string; attachments?: string[] } | null;
  };
  interrupt: { params: Record<string, never>; result: null };
  clearQueue: { params: Record<string, never>; result: null };

  newSession: { params: Record<string, never>; result: EngineStatus };
  listSessions: { params: { limit?: number }; result: SessionSummaryDTO[] };
  resumeSession: { params: { id: string }; result: EngineStatus };
  peekSession: {
    params: { id: string };
    result: { title: string; cwd: string; items: ChatItem[] };
  };
  deleteSession: { params: { id: string }; result: { ok: boolean } };
  /** Drop everything after a user message, handing its text back for editing. */
  rollback: { params: { messageId: string }; result: { text: string; attachments?: string[] } };

  /** Signing in and out, and the agent's browser panel. */
  importBrowserSession: { params: Record<string, never>; result: BrowserImportResult };
  applySignIn: {
    params: {
      cookies: { name: string; value: string }[];
      account?: { name?: string; email?: string };
    };
    result: { ok: boolean };
  };
  applySignOut: { params: Record<string, never>; result: { ok: boolean } };
  /** The real browser a sign-in would open, or null when none is installed. */
  signInBrowserInfo: { params: Record<string, never>; result: { name: string; channel: string } | null };
  /** Open that browser on OnFlip's profile and wait for a ChatGPT session. */
  signInWithBrowser: {
    params: Record<string, never>;
    result: { ok: boolean; reason?: string; browser?: string };
  };
  /** The user says they are done in the window: close it and check. */
  finishBrowserSignIn: { params: Record<string, never>; result: boolean };
  cancelBrowserSignIn: { params: Record<string, never>; result: boolean };
  /**
   * Save (or, with an empty string, remove) the Gemini API key, checking it
   * against Google before answering. Gemini's whole sign-in.
   */
  setGeminiKey: { params: { key: string }; result: { ok: boolean; reason?: string } };
  setBrowserViewport: {
    params: { width: number; height: number; scale?: number };
    result: { ok: boolean };
  };
  browserInput: { params: BrowserInputDTO; result: boolean };

  recentProjects: { params: Record<string, never>; result: RecentProjectDTO[] };
  openProject: { params: { dir: string }; result: EngineStatus };
  /** A folder-less chat in a private scratch workspace. */
  openScratch: { params: Record<string, never>; result: EngineStatus };
  changeCwd: { params: { dir: string }; result: EngineStatus };

  listModels: { params: Record<string, never>; result: ModelDTO[] };
  refreshModels: { params: Record<string, never>; result: ModelDTO[] };
  setModel: { params: { slug: string }; result: EngineStatus };
  setThinking: { params: { level: ThinkingLevel | null }; result: EngineStatus };
  setApproval: { params: { mode: ApprovalMode }; result: EngineStatus };
  listSubTasks: { params: Record<string, never>; result: SubTaskDTO[] };
  setShell: { params: { enabled: boolean }; result: EngineStatus };
  setNetwork: { params: { enabled: boolean }; result: EngineStatus };

  getConfig: { params: Record<string, never>; result: ConfigView };
  setConfigValue: { params: { key: string; value: unknown }; result: ConfigView };
  setRule: { params: { pattern: string; action: RuleAction }; result: ConfigView };
  deleteRule: { params: { pattern: string }; result: ConfigView };

  compact: { params: Record<string, never>; result: { ok: boolean } };
  sessionDiff: { params: Record<string, never>; result: FileDiff[] };
  undoPreview: {
    params: Record<string, never>;
    /** `token` names the change shown; `undo` refuses if it is no longer last. */
    result: { rel: string; existedBefore: boolean; unavailable?: boolean; token: string } | null;
  };
  undo: { params: { expect?: string }; result: { ok: boolean; message: string } };
  exportTranscript: { params: Record<string, never>; result: ExportResult };

  listChats: {
    params: { scope: "project" | "all"; query?: string };
    result: RemoteChatDTO[];
  };
  attachChat: { params: { id: string; title?: string }; result: EngineStatus };
  listChatProjects: { params: Record<string, never>; result: ChatProjectDTO[] };
  setChatProject: { params: { id: string | null; name?: string }; result: EngineStatus };
  createChatProject: { params: { name: string }; result: EngineStatus };

  /** One paste-ready block describing this install, for bug reports. */
  diagnostics: { params: Record<string, never>; result: { text: string } };
  /** Health checks that are run rather than printed; see src/chatgpt/doctor.ts. */
  doctor: {
    params: Record<string, never>;
    result: {
      status: "ok" | "warn" | "fail";
      checks: { id: string; title: string; status: "ok" | "warn" | "fail"; message: string }[];
    };
  };
  /** The same checks plus a read-only look at ChatGPT's live page. */
  deepDoctor: {
    params: Record<string, never>;
    result: {
      status: "ok" | "warn" | "fail";
      checks: { id: string; title: string; status: "ok" | "warn" | "fail"; message: string }[];
    };
  };

  /** Aggregated counts from the session logs, for the health panel. */
  health: { params: { days?: number }; result: HealthReportDTO };

  /**
   * Whether a file can actually be delivered off this machine right now.
   *
   * `send_file` was documented to the model on every session, whether or
   * not a Telegram bot existed to receive anything. A tool that cannot
   * work is worse than an absent one: the model spends a whole round trip
   * discovering it, and it costs its description in the system prompt of
   * every conversation opened.
   */
  setDeliverable: { params: { available: boolean }; result: null };

  status: { params: Record<string, never>; result: EngineStatus };
}

export type EngineMethodName = keyof EngineMethods;
