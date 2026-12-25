"use strict";

/**
 * ChatGPT's page as it stood in December 2026.
 *
 * OnFlip stopped working and the user asked how the page had changed. Two
 * pages are live at once. Signed in: a reply can be several markdown roots,
 * status lines are drawn like replies in a quieter tone, every turn says
 * whether it is finished, code is drawn by CodeMirror with the lines off
 * screen left out, and hidden copies of the composer and Stop button sit in
 * the document. Signed out: a different, lighter page altogether, reached
 * only for a moment before the address changes to the sign-in form.
 *
 * The structures below are those of the real pages with invented words. They
 * run here on the smallest DOM that can hold them; a real browser runs the
 * same ones through the whole driver in scripts/check-chatgpt-page.js.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

process.env.ONFLIP_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "onflip-page-2026-12-"));
const S = require("../dist/chatgpt/selectors");
const browser = require("../dist/chatgpt/browser-client");
const { parseTurn } = require("../dist/agent/protocol");

const SHAPE = {
  part: S.REPLY_PART_QUERY,
  box: S.REPLY_BOX_QUERY,
  exchange: S.EXCHANGE_QUERY,
  thread: S.THREAD_QUERY,
  marks: S.TURN_MARKS,
};

// --- a DOM small enough to read ----------------------------------------------

const VOID = new Set(["br", "img", "input"]);

class Node {
  constructor(tag, attrs = {}) {
    this.nodeType = tag === "#text" ? 3 : 1;
    this.tagName = tag.toUpperCase();
    this.attrs = attrs;
    this.childNodes = [];
    this.parentElement = null;
    this.nodeValue = "";
  }
  get className() {
    return this.attrs.class ?? "";
  }
  get src() {
    return this.attrs.src ?? "";
  }
  get textContent() {
    return this.nodeType === 3 ? this.nodeValue : this.childNodes.map((c) => c.textContent).join("");
  }
  getAttribute(name) {
    return name in this.attrs ? this.attrs[name] : null;
  }
  all() {
    return this.childNodes.flatMap((c) => [c, ...c.all()]);
  }
  contains(other) {
    for (let n = other; n; n = n.parentElement) if (n === this) return true;
    return false;
  }
  matches(selector) {
    return parseSelector(selector).some((parts) => matchesFrom(this, parts));
  }
  closest(selector) {
    for (let n = this; n; n = n.parentElement) if (n.nodeType === 1 && n.matches(selector)) return n;
    return null;
  }
  querySelectorAll(selector) {
    return this.all().filter((n) => n.nodeType === 1 && n.matches(selector));
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  compareDocumentPosition(other) {
    const order = globalThis.document.all();
    return order.indexOf(other) > order.indexOf(this) ? 4 : 2;
  }
}

/** Tag, #id, .class, [attr], [attr='v'] with $ ^ *, :not(…), and descendants. */
function parseSelector(selector) {
  return selector.split(/,(?![^()]*\))/).map((one) => one.trim().split(/\s+(?![^[(]*[\])])/));
}
function matchesFrom(node, parts) {
  if (!matchesOne(node, parts[parts.length - 1])) return false;
  if (parts.length === 1) return true;
  for (let up = node.parentElement; up; up = up.parentElement) if (matchesFrom(up, parts.slice(0, -1))) return true;
  return false;
}
function matchesOne(node, compound) {
  const not = [...compound.matchAll(/:not\(([^)]*)\)/g)];
  if (not.some((m) => matchesOne(node, m[1]))) return false;
  const rest = compound.replace(/:not\([^)]*\)/g, "");
  const tag = /^[a-z][\w-]*/i.exec(rest);
  if (tag && tag[0].toUpperCase() !== node.tagName) return false;
  for (const m of rest.matchAll(/\.([\w-]+)/g)) {
    if (!rest.includes("[") && !node.className.split(/\s+/).includes(m[1])) return false;
  }
  for (const m of rest.matchAll(/#([\w-]+)/g)) if (node.getAttribute("id") !== m[1]) return false;
  for (const [, name, op, value] of rest.matchAll(/\[([\w-]+)(?:([$^*]?)=['"]?([^'"\]]*)['"]?)?\]/g)) {
    const got = node.getAttribute(name);
    if (got === null) return false;
    if (value === undefined) continue;
    const ok = { "": got === value, $: got.endsWith(value), "^": got.startsWith(value), "*": got.includes(value) }[op];
    if (!ok) return false;
  }
  return true;
}

function parse(html) {
  const root = new Node("body");
  let at = root;
  for (const [, close, tag, attrs, words] of html.matchAll(/<(\/?)([a-z][\w-]*)([^>]*)>|([^<]+)/gi)) {
    if (words !== undefined) {
      const t = new Node("#text");
      t.nodeValue = words;
      t.parentElement = at;
      at.childNodes.push(t);
    } else if (close) {
      at = at.parentElement ?? root;
    } else {
      const found = {};
      for (const [, name, value] of attrs.matchAll(/([\w-]+)(?:=(?:"([^"]*)"))?/g)) found[name] = value ?? "";
      const n = new Node(tag, found);
      n.parentElement = at;
      at.childNodes.push(n);
      if (!VOID.has(tag)) at = n;
    }
  }
  return root;
}

/** Run `fn` with `html` as the page. */
function on(html, fn) {
  const saved = { document: globalThis.document, NodeFilter: globalThis.NodeFilter };
  const body = parse(html);
  globalThis.NodeFilter = { SHOW_TEXT: 4 };
  body.body = body;
  body.createTreeWalker = (root) => {
    const texts = root.all().filter((n) => n.nodeType === 3);
    return { nextNode: () => texts.shift() ?? null };
  };
  globalThis.document = body;
  try {
    return fn(body);
  } finally {
    Object.assign(globalThis, saved);
  }
}

/** The newest reply, found and read as the driver does. */
function readNewest(html) {
  return on(html, (page) => {
    for (const sel of S.ASSISTANT_SELECTORS) {
      const all = page.querySelectorAll(sel);
      if (all.length) return browser.EXTRACT_REPLY(all[all.length - 1], SHAPE);
    }
    return "";
  });
}

const part = (html, tone) =>
  `<div data-markdown-text-style="assistant-message"${tone ? ` data-markdown-text-tone="${tone}"` : ""}>${html}</div>`;
const turn = (said, answer, state = "complete") =>
  `<div data-turn-key="k"><div data-talvt-turn-state="${state}">` +
  `<div data-chatgpt-search-unit-key="0:0:user"><div data-user-message-bubble="true">${said}</div></div>` +
  `<div><h4 data-conversation-role="assistant">ChatGPT said:</h4>${answer}</div></div></div>`;
const T = "```";

// --- one reply, several parts --------------------------------------------------

test("a reply split over several markdown roots is read whole", () => {
  // Reading only the last root returned "That is all." and dropped the call.
  const block = '<div data-code-block="true"><div><span>onflip</span><button>Copy</button></div><div data-code-block-source><code>tool: read\npath: a.txt</code></div></div>';
  const reply = readNewest(
    turn("hi", `<div data-response-body>${part("<p>Reading it.</p>")}${part(block)}${part("<p>That is all.</p>")}</div>`)
  );
  assert.equal(reply, `Reading it.\n\n${T}onflip\ntool: read\npath: a.txt\n${T}\n\nThat is all.`);
  assert.equal(parseTurn(reply).calls.length, 1);
});

test("two boxes with one message id are one message; two ids are two", () => {
  const box = (id, words) => `<div data-chatgpt-selection-message-id="${id}">${part(`<p>${words}</p>`)}</div>`;
  assert.equal(readNewest(turn("hi", box("m1", "First half.") + box("m1", "Second half."))), "First half.\n\nSecond half.");
  // The half that matters: an earlier message in the same exchange is not
  // part of this one, or its tool call would run a second time.
  assert.equal(readNewest(turn("hi", box("m1", "An earlier message.") + box("m2", "The reply."))), "The reply.");
});

test("a part inside a part is not read twice", () => {
  const nested = `<div data-response-body>${part(`<p>Outer.</p>${part("<p>Inner.</p>")}`)}</div>`;
  assert.equal(readNewest(turn("hi", nested)), "Outer.\n\nInner.");
});

test("the previous exchange is never part of this reply", () => {
  const page = turn("one", part("<p>Old answer.</p>")) + turn("two", part("<p>New answer.</p>"));
  assert.equal(readNewest(page), "New answer.");
});

// --- status lines ----------------------------------------------------------------

test("a status line is not the answer when there is one", () => {
  const status = part("<p>Looking through the files.</p>", "tertiary");
  const answer = part("<p>It is on line 4.</p>", "primary");
  assert.equal(readNewest(turn("hi", `<div data-response-body>${status}${answer}</div>`)), "It is on line 4.");
  assert.equal(readNewest(turn("hi", `<div data-response-body>${answer}${status}</div>`)), "It is on line 4.");
});

test("a status line alone is marked while the turn is being written, and read once it is over", () => {
  const status = part("<p>Looking through the files.</p>", "tertiary");
  const during = readNewest(turn("hi", status, "in_progress"));
  assert.equal(during.charCodeAt(0), 2, "marked as not an answer yet");
  // Nothing else ever came: those words are the reply, and dropping them
  // would leave the turn with nothing at all.
  assert.equal(readNewest(turn("hi", status, "complete")), "Looking through the files.");
  assert.equal(readNewest(status), "Looking through the files.", "and a page that says nothing about its state is believed");
});

// --- code blocks -------------------------------------------------------------------

const mirror = (lines, extra = "") =>
  `<div data-code-block="true"><div><span data-markdown-copy="exclude">onflip</span><button>Copy</button></div>` +
  `<div class="cm-editor"><div class="cm-gutters"><div>1</div></div><div class="cm-content">` +
  lines.map((l) => (l === null ? '<div class="cm-gap"></div>' : `<div class="cm-line">${l || "<br>"}</div>`)).join("") +
  `</div></div>${extra}</div>`;

test("a CodeMirror block keeps its line breaks and its language", () => {
  const reply = readNewest(turn("hi", part(mirror(["tool: write", "path: a.txt", "content: |", "  one", "", "  two"]))));
  assert.equal(reply, `${T}onflip\ntool: write\npath: a.txt\ncontent: |\n  one\n\n  two\n${T}`);
});

test("lines CodeMirror has not drawn come from the editor's own document", () => {
  const whole = ["tool: write", "path: a.txt", "content: |", "  1", "  2", "  3"].join("\n");
  const page = turn("hi", part(mirror(["tool: write", null, "  3"])));
  for (const handle of ["cmTile", "cmView"]) {
    const reply = on(page, (doc) => {
      const view = { view: { state: { doc: { toString: () => whole } } } };
      doc.querySelector(".cm-content")[handle] = handle === "cmTile" ? { root: view } : { rootView: view };
      return browser.EXTRACT_REPLY(doc.querySelector(S.REPLY_PART_QUERY), SHAPE);
    });
    assert.equal(reply, `${T}onflip\n${whole}\n${T}`, handle);
  }
});

test("a block with lines missing is left open, so no file is written from it", () => {
  const reply = readNewest(turn("hi", part(mirror(["tool: write", "path: a.txt", "content: |", "  1", null, "  900"]))));
  assert.ok(reply.includes("\u0000"), "the gap is marked for the driver");
  const sent = reply.split("\u0000").join("");
  const parsed = parseTurn(sent);
  assert.equal(parsed.calls.length, 0);
  assert.ok(parsed.malformed, "the model is asked for it again");
});

test("the light page's label is dropped from beside the block and kept on it", () => {
  const row =
    '<li data-message-role="assistant" id="a"><h4 data-message-attribution="">ChatGPT said:</h4><div data-assistant-markdown="" data-assistant-markdown-root="">' +
    '<p>Here it is.</p><div><span data-message-content-controls=""><button>Copy</button></span><div><span>onflip</span></div>' +
    '<pre><code data-code-language="onflip">tool: done</code></pre></div></div></li>';
  assert.equal(readNewest(row), `Here it is.\n\n${T}onflip\ntool: done\n${T}`);
  // A sentence before a block is not a label, even a one-word one.
  const words = '<div data-assistant-markdown-root=""><p>Example</p><pre><code data-code-language="js">x()</code></pre></div>';
  assert.equal(readNewest(`<li data-message-role="assistant">${words}</li>`), `Example\n\n${T}js\nx()\n${T}`);
});

// --- is it finished? -----------------------------------------------------------------

const state = (html) => on(html, () => browser.REPLY_STATE(SHAPE));

test("the turn's own state is read, and silence is not taken for an answer", () => {
  assert.equal(state(turn("hi", part("<p>x</p>"), "complete")), "done");
  assert.equal(state(turn("hi", part("<p>x</p>"), "in_progress")), "writing");
  assert.equal(state(turn("hi", part("<p>x</p>"), "some_new_word")), null);
  assert.equal(state(part("<p>x</p>")), null);
  assert.equal(state("<p>nothing</p>"), null);
  const row = (mark) => `<li data-message-role="assistant"${mark}><div data-assistant-markdown-root="">x</div></li>`;
  assert.equal(state(row(' data-message-complete=""')), "done");
  assert.equal(state(row(' data-message-complete=""') + row("")), "writing");
  // The mark may have been renamed. A row without it proves nothing then.
  assert.equal(state(row("")), null);
});

// --- the rest of the page ----------------------------------------------------------------

test("a thread is read back in order, one entry per message", () => {
  const page =
    turn("Fix it.", `<div data-response-body>${part("<p>Working on it.</p>", "tertiary")}${part("<p>Done:</p>")}${part("<p>line 4.</p>")}</div>`) +
    turn("Thanks.", part("<p>Any time.</p>"));
  assert.deepEqual(on(page, () => browser.READ_THREAD(SHAPE)), [
    { role: "user", content: "Fix it." },
    { role: "assistant", content: "Done:\n\nline 4." },
    { role: "user", content: "Thanks." },
    { role: "assistant", content: "Any time." },
  ]);
  const old = '<div data-message-author-role="user">Hi</div><div data-message-author-role="assistant">Hello</div><div data-message-author-role="tool">x</div>';
  assert.deepEqual(on(old, () => browser.READ_THREAD(SHAPE)), [
    { role: "user", content: "Hi" },
    { role: "assistant", content: "Hello" },
  ]);
});

test("the model's image is collected and the person's own upload is not", () => {
  const page =
    '<div data-turn-key="k"><div data-chatgpt-search-unit-key="0:0:user"><img src="blob:upload"><div data-user-message-bubble="true">Redraw this</div></div>' +
    '<div><img src="blob:drawn"></div></div>';
  // An indirect eval: the program is an expression, as the page receives it.
  assert.deepEqual(on(page, () => (0, eval)(browser.FIND_REPLY_IMAGES)), ["blob:drawn"]);
  // In a Temporary Chat both speakers share one row, and only the order tells.
  const flat = '<div data-turn-key="k"><img src="blob:upload"><div data-user-message-bubble="true">Redraw</div><img src="blob:drawn"></div>';
  assert.deepEqual(on(flat, () => (0, eval)(browser.FIND_REPLY_IMAGES)), ["blob:drawn"]);
});

test("the conversation is left out of what the page itself is saying, on every page", () => {
  // Two programs named only the attribute that went away in October, so an
  // answer about rate limiting read as ChatGPT limiting the account.
  for (const program of [browser.PAGE_NOTICE_TEXT, browser.REFUSAL_WORDS]) {
    assert.ok(program.includes(S.ANY_MESSAGE_QUERY));
  }
  for (const html of [
    turn("x", part("<p>y</p>")),
    '<li data-message-role="assistant"><div data-assistant-markdown-root="">y</div></li>',
    '<div data-message-author-role="assistant">y</div>',
  ]) {
    assert.ok(on(html, (page) => page.querySelectorAll(S.ANY_MESSAGE_QUERY).length) > 0, html);
  }
});

// --- the controls ----------------------------------------------------------------------------

const hits = (list, html) => on(html, (page) => list.filter((s) => !s.includes(":has(")).some((s) => page.querySelector(s)));

test("one button that sends and stops is each of them only while it is", () => {
  const button = (label) => `<form><button data-composer-submit="" type="submit" aria-label="${label}">x</button></form>`;
  assert.equal(hits(S.SEND_SELECTORS, button("Send message")), true);
  assert.equal(hits(S.STOP_SELECTORS, button("Send message")), false);
  assert.equal(hits(S.SEND_SELECTORS, button("Stop generating")), false, "pressing it would stop the reply");
  assert.equal(hits(S.STOP_SELECTORS, button("Stop generating")), true);
});

test("the send control that reads no words is tied to the message box and refuses Stop", () => {
  const last = S.SEND_SELECTORS[S.SEND_SELECTORS.length - 1];
  assert.match(last, /^form:has\(\[role='textbox'\]/, "other forms on the page have submit buttons too");
  assert.match(last, /:not\(\[aria-label\*='Stop'\]\)$/);
});

test("a file goes to the general picker and not the photo one before it", () => {
  const pick = (html) =>
    on(html, (page) => {
      for (const s of S.FILE_INPUT_SELECTORS) {
        const found = page.querySelector(s);
        if (found) return found.getAttribute("id");
      }
      return null;
    });
  assert.equal(pick('<input type="file" accept="image/*,video/*" multiple id="photos"><input type="file" multiple aria-label="Attach files" id="any">'), "any");
  assert.equal(pick('<input type="file" accept="image/*" multiple id="photos"><input type="file" multiple id="any">'), "any");
  assert.notEqual(pick('<input type="file" id="only">'), null);
});

test("a send control seen by the send is not reported missing afterwards", () => {
  const after = { composer: 1, assistant: 1, send: 0, stop: 0 };
  assert.deepEqual(browser.judgePageCensus(after, true), []);
  assert.deepEqual(browser.judgePageCensus(after), ["the send or stop control"]);
  assert.deepEqual(browser.judgePageCensus({ ...after, composer: 0 }, true), ["the message box"]);
});

// --- signed out --------------------------------------------------------------------------------

test("the sign-in form is known by its address, not by what the address mentions", () => {
  for (const url of [
    "https://chatgpt.com/auth/login?next=%2F%3Ftemporary-chat%3Dtrue&mweb_fallback=1",
    "https://chatgpt.com/auth/login_with",
    "https://auth.openai.com/log-in",
    "https://chatgpt.com/login",
  ]) {
    assert.equal(S.isLoginPage(url), true, url);
  }
  for (const url of [
    "https://chatgpt.com/?temporary-chat=true",
    "https://chatgpt.com/c/123?from=/auth/login",
    "https://chatgpt.com/auth/callback",
    "https://example.com/auth/login",
    "https://notchatgpt.com/auth/login",
    "about:blank",
    "",
  ]) {
    assert.equal(S.isLoginPage(url), false, url);
  }
});

test("a session ChatGPT no longer accepts is refused at once, after the stored one has had its turn", () => {
  const at = { sessionLive: false, storedCookies: 0, storedJarSpent: false, looksSignedOut: true, onLoginPage: true };
  // The cookie is still there; the sign-in form says what it is worth.
  assert.equal(browser.anonymousPageRecovery({ ...at, profileSessionCookies: 2 }), "session-expired");
  assert.equal(browser.anonymousPageRecovery({ ...at, profileSessionCookies: 0 }), "no-session");
  assert.equal(browser.anonymousPageRecovery({ ...at, profileSessionCookies: 2, storedCookies: 5 }), "inject");
  assert.equal(browser.anonymousPageRecovery({ ...at, profileSessionCookies: 2, onLoginPage: false }), "proceed");
});

test("a missing cookie alone does not throw away a chat on a live session", () => {
  const live = { sessionLive: true, profileSessionCookies: 0, storedCookies: 5, storedJarSpent: false };
  assert.equal(browser.anonymousPageRecovery({ ...live, looksSignedOut: false }), "proceed");
  assert.equal(browser.anonymousPageRecovery({ ...live, looksSignedOut: true }), "reload");
  assert.equal(browser.anonymousPageRecovery({ ...live, looksSignedOut: false, onLoginPage: true }), "reload");
});

// --- what the browser calls itself -----------------------------------------------------------------

test("a headless browser gives its own name, less the word that says so", () => {
  const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.0.0 Safari/537.36";
  assert.equal(browser.ordinaryUserAgent(mac), mac.replace("HeadlessChrome", "Chrome"));
  assert.equal(browser.ordinaryUserAgent("curl/8.0"), null);
  assert.equal(browser.ordinaryUserAgent(""), null);
});

test("and before it has been asked, at least the right system is named", () => {
  assert.match(browser.defaultUserAgent("darwin"), /Macintosh/);
  assert.match(browser.defaultUserAgent("win32"), /Windows NT 10\.0/);
  assert.match(browser.defaultUserAgent("linux"), /X11; Linux/);
  for (const p of ["darwin", "win32", "linux"]) assert.ok(browser.ordinaryUserAgent(browser.defaultUserAgent(p)));
});
