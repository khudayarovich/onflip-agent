/**
 * Every way this app reaches into ChatGPT's DOM, in one place.
 *
 * These are the whole surface area of the coupling to someone else's web app,
 * and they are the thing most likely to break without warning: ChatGPT ships
 * changes continuously and owes this project nothing. Scattered across a
 * 4,000-line transport they were impossible to audit; gathered here, "what
 * would we have to change if the page changed?" has an answer you can read in
 * a minute.
 *
 * Each list is tried in order and the order is a preference, not a fallback of
 * last resort: the most specific and most stable selector goes first (a
 * `data-testid` ChatGPT sets deliberately), then an id, then structural or
 * ARIA shapes that survive a rename. A looser entry must still be unable to
 * match the wrong thing — see `ASSISTANT_SELECTORS`, where a selector that
 * could match the *user's* turn once caused the message OnFlip had just sent
 * to be read back and parsed as the reply.
 *
 * `joined` beside each list is the same selectors as one comma-separated
 * query. Use it wherever the answer is "is any of these present?", because
 * that is one round trip to the browser instead of one per selector; use the
 * list wherever which one matched decides what happens next.
 *
 * Three generations of the page are named here, and all three are live
 * somewhere at once, because ChatGPT rolls a page out account by account:
 *
 *   1. until October 2026: `data-message-author-role` on every message;
 *   2. the signed-in page since: a ProseMirror textbox, a bubble for the
 *      user, markdown roots for the reply, each exchange in a turn that says
 *      whether it is finished;
 *   3. the light page ("mweb"), which signed-out visitors get at any window
 *      size: a plain textarea, one submit button that is also the stop
 *      control, and a list of `data-message-role` rows. Measured 2026-12-25.
 *
 * A control being in the document does not mean it is on the page. The
 * signed-in page keeps a hidden copy of its composer and an idle, hidden Stop
 * button, so "the first match" is often the wrong one: ask for the first
 * match that is *shown* (`shown` in browser-client.ts).
 */

/** One CSS query matching any of `selectors`. */
export function joined(selectors: readonly string[]): string {
  return selectors.join(", ");
}

/** The message box. */
export const COMPOSER_SELECTORS = [
  "#prompt-textarea",
  "div[contenteditable='true'][id='prompt-textarea']",
  // The frontend of October 2026: no id, a ProseMirror textbox labelled
  // "Ask ChatGPT" inside the form. Measured on a Free and a Pro Lite
  // account on 2026-10-16.
  "form div[role='textbox'][contenteditable='true']",
  // The light page: a plain textarea.
  "textarea[data-mobile-composer-prompt]",
  "textarea[data-id='root']",
  "[data-composer-markdown][contenteditable='true']",
  "div.ProseMirror[contenteditable='true']",
  "form textarea",
] as const;
export const COMPOSER_QUERY = joined(COMPOSER_SELECTORS);

/**
 * Where an assistant reply lives on the page.
 *
 * Every one of these has to be unable to match the *user's* turn. The looser
 * ones used to match any conversation turn's `.markdown`, so before the
 * assistant had rendered a word the newest turn was the message OnFlip had
 * just sent — and it was read back and parsed as a reply.
 */
export const ASSISTANT_SELECTORS = [
  "[data-message-author-role='assistant']",
  // The frontend of October 2026 dropped `data-message-author-role`
  // altogether. A reply is an `h4[data-conversation-role='assistant']`
  // heading ("ChatGPT said:") followed by a markdown root carrying this
  // attribute; the user's bubble has no markdown root, so this cannot read
  // the sent message back as the reply. Measured 2026-10-16 (issue #1).
  "[data-markdown-text-style='assistant-message']",
  // The light page. Its rows also hold sources, promotions and controls, so
  // the reply is the markdown root inside the row and never the row itself.
  "[data-message-role='assistant'] [data-assistant-markdown-root]",
  // The signed-in page's own wrapper around a reply, should the attribute on
  // the markdown root be the next thing to go.
  "[data-chatgpt-assistant-response] [data-response-body]",
  "article[data-testid^='conversation-turn'] [data-message-author-role='assistant']",
  ".agent-turn [data-message-author-role='assistant']",
  ".agent-turn .markdown",
] as const;
export const ASSISTANT_QUERY = joined(ASSISTANT_SELECTORS);

/**
 * The parts one reply can be split over, and the box that holds them.
 *
 * Since October 2026 a reply is one *or more* markdown roots. Reading only
 * the last of them lost the beginning of a split reply, tool call and all.
 * Every root in the nearest box belongs to the same message, so they are read
 * together. The box is deliberately the nearest one and never the whole
 * exchange: an exchange can hold two messages, and two copies of a tool call
 * read as one reply would run it twice.
 */
export const REPLY_PART_QUERY = joined([
  "[data-markdown-text-style='assistant-message']",
  "[data-assistant-markdown-root]",
]);
export const REPLY_BOX_QUERY = joined([
  "[data-response-body]",
  "[data-chatgpt-selection-message-id]",
  "[data-chatgpt-assistant-response]",
  "[data-chatgpt-search-unit-key$=':assistant']",
  "[data-message-role='assistant']",
]);
/** One exchange: a user message and everything ChatGPT did about it. */
export const EXCHANGE_QUERY = "[data-turn-key]";

/**
 * Attributes read for their value rather than matched on.
 *
 * `turnState` is "in_progress" or "complete" on the signed-in page's turns;
 * `rowComplete` appears on a light-page row once its reply is finished;
 * `messageId` ties together the boxes of one message.
 */
export const TURN_MARKS = {
  turnState: "data-talvt-turn-state",
  rowComplete: "data-message-complete",
  messageId: "data-chatgpt-selection-message-id",
} as const;

/** The user's own turns, for proving a send actually landed. */
export const USER_TURN_SELECTORS = [
  "[data-message-author-role='user']",
  // October 2026: the user's turn is a bubble with this attribute and no
  // role attribute at all. The signed-in page writes "true" into it and the
  // light page leaves it empty, so only its presence is asked for.
  "[data-user-message-bubble]",
] as const;
export const USER_TURN_QUERY = joined(USER_TURN_SELECTORS);

/**
 * The control shown while a reply is being generated.
 *
 * Deliberately loose at the tail: `aria-label*='stop'` can match controls that
 * have nothing to do with generation, which is why a visible stop button is
 * only ever allowed to end a wait *sooner* and never to keep one going.
 */
export const STOP_SELECTORS = [
  "button[data-testid='stop-button']",
  // The newer composer folds send and stop into one control and tells them
  // apart by label.
  "#composer-submit-button[aria-label='Stop streaming']",
  // October 2026: the form's send control becomes a plain button labelled
  // "Stop" while the reply is written, and lingers a while after the text
  // has landed — which is why a stop control may only shorten a wait.
  "form button[aria-label='Stop']",
  // The light page has one button for both, told apart by its label.
  "button[data-composer-submit][aria-label*='Stop']",
  "button[aria-label*='Stop']",
  "button[aria-label*='stop']",
] as const;
export const STOP_QUERY = joined(STOP_SELECTORS);

/** The send control. */
export const SEND_SELECTORS = [
  "button[data-testid='send-button']",
  "button[data-testid='composer-send-button']",
  // October 2026: the form's submit button, labelled "Send", no test id.
  "form button[type='submit'][aria-label='Send']",
  // The light page's button, only while it is the send control.
  "button[data-composer-submit]:not([aria-label*='Stop'])",
  "button[aria-label*='Send']",
  // Last, and the one entry that reads no words: the submit button of the
  // form the message box is in. ChatGPT's labels follow the account's
  // language, and a page in Russian has no "Send" anywhere on it. Scoped to
  // the composer's own form, because the page has other forms with a submit
  // button of their own.
  "form:has([role='textbox'][contenteditable='true']) button[type='submit']:not([aria-label*='Stop'])",
] as const;
export const SEND_QUERY = joined(SEND_SELECTORS);

/**
 * Where the page says which model the chat will use.
 *
 * Measured against the live page on 2026-09-05: the control is a composer
 * "pill" carrying **no `data-testid` and no `aria-label`** — its whole
 * identity is `aria-haspopup="menu"` plus `data-tone="neutral"`, with the
 * model's name as its text. Every selector previously in this list therefore
 * matched nothing, which meant `verifyPageModel` had quietly stopped being
 * able to verify anything: a chat that opened on the wrong model no longer
 * said so, on an app whose whole promise is running on Luna. The dead
 * selectors are kept below the working ones because a `data-testid` is the
 * better handle if ChatGPT ever adds one back.
 *
 * The working forms are scoped to the composer's own form, because
 * `aria-haspopup="menu"` alone is a shape plenty of other controls share.
 */
export const MODEL_SWITCHER_SELECTORS = [
  // October 2026: the pill is labelled, at last. A Free account has no pill
  // at all on this frontend, which `verifyPageModel` reads as nothing to
  // verify.
  "form button[aria-haspopup='menu'][aria-label='Select ChatGPT model']",
  "form button[aria-label='Select ChatGPT model']",
  "form button[aria-haspopup='menu'][data-tone='neutral']",
  "form button.__composer-pill--neutral[aria-haspopup='menu']",
  "[data-testid='model-switcher-dropdown-button']",
  "button[aria-label*='Model selector']",
  "button[aria-label*='model picker']",
] as const;
export const MODEL_SWITCHER_QUERY = joined(MODEL_SWITCHER_SELECTORS);

/**
 * The hidden input files are attached through.
 *
 * Both current pages put a photo picker *before* the general one, and both
 * take several files, so "the first input that takes several" handed a source
 * file to a control that accepts only images. The general input is the
 * labelled one, or the one that does not ask for images.
 */
export const FILE_INPUT_SELECTORS = [
  "input[type='file'][aria-label='Attach files']",
  "input[type='file'][multiple]:not([accept*='image'])",
  "input[type='file'][multiple]",
  "input[type='file']",
] as const;
export const FILE_INPUT_QUERY = joined(FILE_INPUT_SELECTORS);

/** Transient notices — throttles, errors — that ChatGPT shows outside the thread. */
export const TOAST_QUERY = "[role='alert'], [role='status'], [data-sonner-toast], .toast";

/**
 * The conversation's own words, in every generation of the page.
 *
 * Used to tell a thread from a login wall, and to leave the conversation out
 * when the page is read for ChatGPT's notices. That second use is why it must
 * keep up with the page: for two months it named only the old attribute in
 * two of the three programs that needed it, so a reply *about* rate limits
 * was read as ChatGPT throttling the account.
 */
export const ANY_MESSAGE_QUERY = joined([
  "[data-message-author-role]",
  "[data-user-message-bubble]",
  "[data-markdown-text-style='assistant-message']",
  "[data-response-body]",
  "[data-conversation-role]",
  "[data-message-role]",
]);

/** One node per message part, in document order, for reading a whole thread back. */
export const THREAD_QUERY = joined([
  "[data-message-author-role]",
  "[data-user-message-bubble]",
  "[data-markdown-text-style='assistant-message']",
  "[data-message-role='assistant'] [data-assistant-markdown-root]",
]);

/**
 * Is this address ChatGPT's sign-in page?
 *
 * Since December 2026 a signed-out visit to a chat is sent here, a moment
 * after the page has loaded, so there is no composer to wait for and no
 * anonymous wording to read. Judged on the parsed address: the chat's own URL
 * can carry the sign-in path in its query string.
 */
export function isLoginPage(url: string): boolean {
  try {
    const { hostname, pathname } = new URL(url);
    if (hostname === "auth.openai.com") return true;
    if (!/(^|\.)(chatgpt|openai)\.com$/.test(hostname)) return false;
    return /^\/auth\/(?:log-?in|sign-?in)(?:\/|_|$)/.test(pathname) || /^\/log-?in\/?$/.test(pathname);
  } catch {
    return false;
  }
}

/**
 * A link to one of the account's own conversations. Only a signed-in page
 * has any, so it tells a login wall from a sidebar that merely holds a chat
 * whose title says "Log in … Sign up".
 */
export const HISTORY_QUERY = "a[href*='/c/']";
