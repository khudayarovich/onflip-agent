"use strict";

/**
 * A reply ChatGPT finished is a reply, whatever the page shows.
 *
 * Read from this machine's own log, on a Free account, after an afternoon of
 * work: ten times in one session a reply finished on the wire —
 * `finished_successfully`, 52 to 4,430 characters, within ten seconds of the
 * send — and OnFlip never read it off the page. ChatGPT now keeps only the
 * last few turns of a long chat on the page, so no count rises when one
 * arrives, and the newest message on it stayed the previous reply. (The stop
 * control was seen: every failure came ninety seconds after its stream
 * ended, which is the silence budget its last sighting restarted.) Each
 * time: "the sent message never appeared", a dropped chat and the whole
 * transcript typed again, 44,000 to 63,000 characters. The account's
 * allowance then ran out, the page said so — "unavailable until usage resets
 * at 3:42 PM" — and OnFlip, not recognising the words, reloaded and retyped
 * the transcript every forty-five seconds until someone noticed.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

process.env.ONFLIP_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "onflip-reply-stream-"));
const browser = require("../dist/chatgpt/browser-client");
const { secondsUntilClock } = require("../dist/chatgpt/backoff");

const PREV = ["```onflip", "tool: browser_snapshot", "```"].join("\n");
const NEW = ["```onflip", "tool: browser_click", "ref: 12", "```"].join("\n");

/**
 * A long chat's page: a fixed window of turns, so neither count moves, and no
 * stop control showing — the reply must be read without one. The newest
 * assistant node's text follows `text()`.
 */
function windowedPage(text, assistants = () => 6) {
  const locator = (selector) => ({
    first() {
      return this;
    },
    last() {
      return this;
    },
    nth() {
      return this;
    },
    async isVisible() {
      return false;
    },
    async count() {
      if (selector.includes("'user'")) return 3;
      if (/assistant|markdown/.test(selector)) return assistants();
      return 0;
    },
    async evaluate() {
      return text();
    },
    async innerText() {
      return text();
    },
  });
  return {
    waitForTimeout: (ms) => new Promise((r) => setTimeout(r, ms)),
    locator,
    evaluate: async () => {
      throw new Error("no revision key");
    },
    url: () => "https://chatgpt.com/?temporary-chat=true",
  };
}

const options = (extra) => ({
  sent: "the new turn ".repeat(20),
  userTurnsBefore: 3,
  lastBefore: PREV,
  timeoutMs: 30_000,
  ...extra,
});

test("in a long chat the newest reply is read, though no count rises and no stop control shows", { timeout: 20_000 }, async () => {
  // Also the other half of the check below: when the page's newest node is
  // the reply, it is the page's copy that is used.
  const streamSeqBefore = browser.__setStreamForTest(null);
  const started = Date.now();
  const arrived = () => Date.now() - started >= 900;
  // The window slides as the reply arrives: one turn fewer on the page.
  const page = windowedPage(() => (arrived() ? NEW : PREV), () => (arrived() ? 5 : 6));
  setTimeout(() => browser.__setStreamForTest({ state: "done", text: NEW, endedAt: Date.now() }), 400);
  const reply = await waitOrError(page, streamSeqBefore);
  assert.equal(reply, NEW);
  // Read off the page — the stream only said when — not rescued from the wire.
  assert.equal(browser.takeReplyMeta()?.acceptedVia, "stream");
  browser.__setStreamForTest(null);
});

test("a reply still being thought about is waited for, not called lost", { timeout: 20_000 }, async () => {
  // The stream opens at once and thinks for longer than the silence window
  // (three seconds at this budget) before a word reaches the page.
  const streamSeqBefore = browser.__setStreamForTest(null);
  const started = Date.now();
  browser.__setStreamForTest({ state: "streaming", text: "", status: "in_progress", endedAt: null });
  const ticking = setInterval(() => {
    const t = Date.now() - started;
    if (t < 5_000) browser.__setStreamForTest({ state: "streaming", text: "", status: "in_progress", endedAt: null, startedAt: started });
  }, 500);
  setTimeout(() => {
    clearInterval(ticking);
    browser.__setStreamForTest({ state: "done", text: NEW, endedAt: Date.now(), startedAt: started });
  }, 5_000);
  const page = windowedPage(() => (Date.now() - started >= 5_200 ? NEW : PREV));
  const reply = await browser
    .waitForReply(page, 6, options({ streamSeqBefore, timeoutMs: 12_000 }))
    .catch((e) => `ERROR: ${e.message}`);
  clearInterval(ticking);
  assert.equal(reply, NEW);
  browser.__setStreamForTest(null);
});

test("a finished reply the page never shows is taken from the stream, in seconds", { timeout: 20_000 }, async () => {
  const streamSeqBefore = browser.__setStreamForTest(null);
  const page = windowedPage(() => PREV);
  browser.__setStreamForTest({ state: "done", text: NEW, endedAt: Date.now() });
  const started = Date.now();
  const reply = await waitOrError(page, streamSeqBefore);
  assert.equal(reply, NEW);
  assert.ok(Date.now() - started < 10_000, `took ${Date.now() - started}ms`);
  assert.equal(browser.takeReplyMeta()?.acceptedVia, "stream-text");
  browser.__setStreamForTest(null);
});

test("an older message the page puts last is not taken for the reply; the stream's text is", { timeout: 20_000 }, async () => {
  // The rule that reads a reused newest node cannot tell an older message
  // from a new one, and on a page that keeps a window of the chat the newest
  // node can be either. An older reply taken as the answer runs its tool
  // calls a second time.
  const OLD = ["```onflip", "tool: write", "path: notes.md", "content: |", "  the first draft", "```"].join("\n");
  const streamSeqBefore = browser.__setStreamForTest(null);
  const started = Date.now();
  const page = windowedPage(() => (Date.now() - started >= 300 ? OLD : PREV));
  setTimeout(() => browser.__setStreamForTest({ state: "done", text: NEW, endedAt: Date.now() }), 200);
  const reply = await waitOrError(page, streamSeqBefore);
  assert.equal(reply, NEW);
  assert.equal(browser.takeReplyMeta()?.acceptedVia, "stream-text");
  browser.__setStreamForTest(null);
});

test("the rest of a cut reply is not second-guessed by a stream that carries only the rest", { timeout: 20_000 }, async () => {
  // Continuing writes into the node that holds the first part, so the page
  // shows the whole and the stream only the new part: they differ from the
  // first word, and neither is wrong.
  const FIRST = "```onflip\ntool: write\npath: big.txt\ncontent: |\n  line one of a long file";
  const MORE = "  line two of a long file\n```";
  const streamSeqBefore = browser.__setStreamForTest(null);
  const started = Date.now();
  const page = windowedPage(() => (Date.now() - started >= 300 ? `${FIRST}\n${MORE}` : FIRST));
  setTimeout(() => browser.__setStreamForTest({ state: "done", text: MORE, endedAt: Date.now() }), 200);
  const reply = await browser
    .waitForReply(page, 6, options({ streamSeqBefore, lastBefore: FIRST, continuation: true }))
    .catch((e) => `ERROR: ${e.message}`);
  assert.equal(reply, `${FIRST}\n${MORE}`);
  browser.__setStreamForTest(null);
});

test("the page's copy and the stream's are the same reply whatever the markup", () => {
  const stream = "Here is the **plan**:\n\n1. Read `src/app.ts`\n2. Fix the _loop_";
  // Re-serialised from the page: different markers and spacing, same words.
  assert.ok(browser.sameReplyText("Here is the plan:\n\n1. Read src/app.ts\n2. Fix the loop", stream));
  // A page still drawing the reply has its opening.
  assert.ok(browser.sameReplyText("Here is the plan: 1. Read src/", stream));
  // A different message is not.
  assert.equal(browser.sameReplyText("The build passed and the tests are green.", stream), false);
  assert.equal(browser.sameReplyText(PREV, NEW), false);
  // Too short for an opening to prove anything: only the whole text will do.
  assert.ok(browser.sameReplyText("Done.", "done"));
  assert.equal(browser.sameReplyText("OK", "OK, here is the file you asked for, in full."), false);
  // A fence's info string past the language never reaches the page: live, the
  // stream said ```onflip id="k2m8qa" where the page said ```onflip.
  const block = "tool: read\npath: src/app.ts\n```";
  assert.ok(browser.sameReplyText("```onflip\n" + block, '```onflip id="k2m8qa"\n' + block));
  // An id anywhere else is still words, and different words still differ.
  assert.equal(
    browser.sameReplyText('Run it with id="k2m8qa" set, then read it back.', "Run it with the defaults, then read it back."),
    false
  );
});

test("the stream names the model that answered and what else the reply carried", () => {
  // Our own message echoed back, the model running code, what came back,
  // and the answer — the shape of a reply that spends a Free account's
  // "data analysis" allowance without a word about it on the page.
  const message = (id, role, recipient, contentType, extra = {}) =>
    `data: ${JSON.stringify({ v: { message: { id, author: { role }, recipient, content: { content_type: contentType, parts: [""] }, status: "finished_successfully", ...extra } } })}`;
  const frames = [
    message("u1", "user", "all", "text"),
    message("a1", "assistant", "python", "code", { metadata: { model_slug: "gpt-5-6-mini" } }),
    message("t1", "tool", "all", "execution_output"),
    message("a2", "assistant", "all", "text", { status: "in_progress" }),
    `data: ${JSON.stringify({ p: "/message/metadata", o: "append", v: { model_slug: "gpt-5-6-t-mini" } })}`,
    `data: ${JSON.stringify({ p: "/message/content/parts/0", o: "append", v: "Checked." })}`,
    `data: ${JSON.stringify({ p: "", o: "patch", v: [{ p: "/message/status", o: "replace", v: "finished_successfully" }] })}`,
    "data: [DONE]",
  ]
    .map((line) => `${line}\n\n`)
    .join("");
  const read = browser.__parseStreamForTest(frames);
  assert.equal(read.text, "Checked.");
  // The answer's own model, not the first one seen.
  assert.equal(read.model, "gpt-5-6-t-mini");
  assert.deepEqual(read.inner, { "assistant>python:code": 1, "tool:execution_output": 1 });
});

/** The reply, or the error's message as a string that will not equal it. */
async function waitOrError(page, streamSeqBefore) {
  return browser.waitForReply(page, 6, options({ streamSeqBefore })).catch((e) => `ERROR: ${e.message}`);
}

test("the stream is believed only once it has finished, successfully, with text, and the page has had a moment", () => {
  const now = 1_000_000;
  const done = (text, status = "finished_successfully", endedAt = now - 5_000) => ({
    state: "done",
    endedAt,
    visible: { status, text },
  });
  assert.equal(browser.streamReplyText(done(NEW), now), NEW);
  assert.equal(browser.streamReplyText(done(NEW, "finished_successfully", now - 1_000), now), null, "no grace for the page");
  assert.equal(browser.streamReplyText(done(NEW, "in_progress"), now), null, "a cut reply");
  assert.equal(browser.streamReplyText(done("   "), now), null, "nothing written");
  assert.equal(browser.streamReplyText({ state: "streaming", endedAt: null, visible: { status: "in_progress", text: NEW } }, now), null);
  assert.equal(browser.streamReplyText(null, now), null);
});

test("the stream keeps the reply's text as it arrives, in pieces", () => {
  const frames = [
    `data: ${JSON.stringify({ v: { message: { id: "m1", author: { role: "assistant" }, recipient: "all", content: { content_type: "text", parts: [""] }, status: "in_progress" } } })}`,
    `data: ${JSON.stringify({ p: "/message/content/parts/0", o: "append", v: "```onflip\n" })}`,
    `data: ${JSON.stringify({ v: "tool: done\n" })}`,
    `data: ${JSON.stringify({ v: "summary: |\n  Ready.\n```" })}`,
    `data: ${JSON.stringify({ p: "", o: "patch", v: [{ p: "/message/status", o: "replace", v: "finished_successfully" }] })}`,
    "data: [DONE]",
  ]
    .map((line) => `${line}\n\n`)
    .join("");
  const read = browser.__parseStreamForTest(frames);
  assert.equal(read.text, "```onflip\ntool: done\nsummary: |\n  Ready.\n```");
  assert.equal(read.textLen, read.text.length);
  assert.equal(read.status, "finished_successfully");
});

/**
 * The stream as it has been since October 2026, cut down from a live
 * recording: the text itself comes in batches of edits, and only the first
 * batch is called a `patch`. A frame leaves out what the last one said.
 */
const sse = (frames) =>
  [...frames.map((f) => `event: delta\ndata: ${JSON.stringify(f)}\n\n`), "data: [DONE]\n\n"].join("");
const opening = (text) => ({
  v: {
    message: {
      id: "m1",
      author: { role: "assistant" },
      recipient: "all",
      content: { content_type: "text", parts: [text] },
      status: "in_progress",
      metadata: { model_slug: "gpt-6" },
    },
  },
});
const says = (v) => ({ p: "/message/content/parts/0", o: "append", v });
const FINISH = [
  { p: "/message/status", o: "replace", v: "finished_successfully" },
  { p: "/message/end_turn", o: "replace", v: true },
  { p: "/message/metadata", o: "append", v: { finish_details: { type: "stop", stop_tokens: [200002] }, is_complete: true } },
];
const BATCHED = [
  opening("Here"),
  { o: "patch", v: [says(" are the numbers.\n\n"), { p: "/message/metadata/model_dil_v2/constants", o: "append", v: { 0: "Here are" } }] },
  { v: [says("```onflip\ntool: write\npath:"), { p: "/message/metadata/content_references", o: "append", v: [{ type: "code" }] }] },
  { v: [says(" numbers.txt\ncontent: |\n  1\n  2\n```")] },
  { v: FINISH },
];

test("batches of edits after the first are read, though nothing calls them that", () => {
  const read = browser.__parseStreamForTest(sse(BATCHED));
  assert.equal(read.text, "Here are the numbers.\n\n```onflip\ntool: write\npath: numbers.txt\ncontent: |\n  1\n  2\n```");
  assert.equal(read.status, "finished_successfully");
  assert.equal(read.model, "gpt-6");
});

test("a long reply is not called cut because a short one finished before it", () => {
  // The short one ends in its first batch, the one that is named, so it was
  // always read right, and that is what armed the check against the next.
  const short = browser.__parseStreamForTest(sse([opening("OK"), { o: "patch", v: FINISH }]));
  assert.equal(short.status, "finished_successfully");
  const long = browser.__parseStreamForTest(sse(BATCHED));
  assert.equal(browser.cutByStream("done", { status: long.status, finishType: null }, true), false);
  // And one that really does stop half way still is.
  const cut = browser.__parseStreamForTest(sse(BATCHED.slice(0, -1)));
  assert.equal(browser.cutByStream("done", { status: cut.status, finishType: null }, true), true);
});

/**
 * One reply written in two stretches, as recorded on 25 December 2026 (the
 * words shortened, the numbers kept): two hidden fragments under 10 and 14,
 * the reply that gathers them under 11, the thinking between them under 12.
 */
const fragment = (id, c) => ({
  v: { message: { id, author: { role: "assistant" }, content: { content_type: "text", parts: ["I"] }, status: "in_progress", recipient: "all", metadata: { is_message_fragment: true, merged_message_id: "whole", is_visually_hidden_from_conversation: true, model_slug: "gpt-6-mini" } } },
  c,
});
const add = (v) => ({ p: "/message/content/parts/0", o: "append", v });
const MERGED = [
  fragment("first", 10),
  { v: { message: { id: "whole", author: { role: "assistant" }, content: { content_type: "text", parts: ["I"] }, status: "in_progress", end_turn: false, recipient: "all", metadata: { is_merged_message: true, model_slug: "gpt-6-mini" } } }, c: 11 },
  { v: { message: { id: "thinking", author: { role: "assistant" }, content: { content_type: "thoughts", thoughts: [] }, status: "finished_successfully", recipient: "all", metadata: {} } }, c: 12 },
  { ...add("’ll write the file.\n\n"), c: 10 },
  { p: "", o: "patch", v: [{ p: "/message/update_time", o: "replace", v: 1 }, add("’ll write the file.\n\n")], c: 11 },
  { v: [{ p: "/message/status", o: "replace", v: "finished_successfully" }, { p: "/message/end_turn", o: "replace", v: false }], c: 10 },
  { p: "/message/update_time", o: "replace", v: 2, c: 11 },
  { p: "", o: "add", v: { message: { id: "recap", author: { role: "assistant" }, content: { content_type: "reasoning_recap", content: "Worked for a few seconds" }, status: "finished_successfully", recipient: "all", metadata: {} } }, c: 13 },
  { ...fragment("second", 14) },
  { o: "patch", v: [{ p: "/message/metadata/streaming_parent_revision", o: "replace", v: 1 }], c: 12 },
  { v: [add("```onflip\ntool: write\npath: a.txt\ncontent: |\n  one\n")], c: 11 },
  { ...add("  two\n```"), c: 14 },
  { p: "", o: "patch", v: [add("  two\n```")], c: 11 },
  { v: [{ p: "/message/status", o: "replace", v: "finished_successfully" }, { p: "/message/metadata", o: "append", v: { finish_details: { type: "stop" } } }], c: 14 },
  { p: "/message/update_time", o: "replace", v: 3, c: 11 },
  // No number: still the message of the frame before.
  { p: "", o: "patch", v: [{ p: "/message/status", o: "replace", v: "finished_successfully" }, { p: "/message/end_turn", o: "replace", v: true }, { p: "/message/metadata", o: "append", v: { finish_details: { type: "stop" } } }] },
];

test("a reply written in two stretches is read once, from the message that gathers them", () => {
  const read = browser.__parseStreamForTest(sse(MERGED));
  assert.equal(read.text, "I’ll write the file.\n\n```onflip\ntool: write\npath: a.txt\ncontent: |\n  one\n  two\n```");
  assert.equal(read.status, "finished_successfully");
  // Until the last frame it is still being written, although its first
  // stretch has finished.
  assert.equal(browser.__parseStreamForTest(sse(MERGED.slice(0, -1))).status, "in_progress");
});

test("an edit for a message that was never opened changes nothing", () => {
  const read = browser.__parseStreamForTest(sse([{ ...opening("Hello"), c: 3 }, { ...add(" there"), c: 9 }, add(" again"), { ...add("."), c: 3 }]));
  assert.equal(read.text, "Hello.");
});

test("a list that is not edits is left alone", () => {
  const read = browser.__parseStreamForTest(
    sse([opening("Hello"), { v: [{ type: "citation", v: "no" }] }, { v: ["no"] }, { v: [] }, { p: "/message/metadata/citations", o: "append", v: [says("no")] }])
  );
  assert.equal(read.text, "Hello");
  assert.equal(read.status, "in_progress");
});

test("a turn the page calls complete is not finished while its stream is open", { timeout: 20_000 }, async () => {
  const streamSeqBefore = browser.__setStreamForTest(null);
  const started = Date.now();
  const whole = `Let me look.\n\n${NEW}`;
  const arrived = () => Date.now() - started >= 2_500;
  const page = windowedPage(() => (arrived() ? whole : "Let me look."));
  page.evaluate = async (fn) => {
    if (fn === browser.REPLY_STATE) return "done";
    throw new Error("no revision key");
  };
  // As seen live: the mark says complete for the first second or so of a
  // turn that is only starting. The words here hold still for far longer
  // than the two polls the mark asks for.
  const open = () =>
    browser.__setStreamForTest({ state: "streaming", text: "Let me look.", status: "in_progress", endedAt: null, startedAt: started });
  open();
  const ticking = setInterval(() => {
    if (!arrived()) return open();
    clearInterval(ticking);
    browser.__setStreamForTest({ state: "done", text: whole, endedAt: Date.now() });
  }, 250);
  const reply = await waitOrError(page, streamSeqBefore);
  clearInterval(ticking);
  assert.equal(reply, whole);
  browser.__setStreamForTest(null);
});

test("ChatGPT's interface tags are not part of the reply, except in somebody's code", () => {
  // As recorded: the page draws these tags and shows only their words.
  const written =
    '<badge color="success"><icon name="check-circle" size="xs" inline/> Completed and verified</badge>\n\nCreated `info.md` in the project folder.';
  assert.ok(browser.sameReplyText("Completed and verified\nCreated `info.md` in the project folder.", written));
  const view = { state: "done", endedAt: 0, visible: { status: "finished_successfully", text: written } };
  assert.equal(browser.streamReplyText(view, 10_000), "Completed and verified\n\nCreated `info.md` in the project folder.");
  // A file is written as it was sent, and code is shown as it was typed.
  for (const code of [
    '````onflip\ntool: write\npath: a.md\ncontent: |\n  ```html\n  <badge color="red">New</badge>\n  ```\n  <badge>New</badge>\n````',
    "```onflip\ntool: write\npath: App.tsx\ncontent: |\n  <icon name=\"x\"/>\n  ```\n  <badge>1</badge>\n```",
    "Use `<badge>` or `<icon name=\"x\"/>` there.",
    "1. Like this:\n   ```jsx\n   <badge>1</badge>\n   ```",
  ]) {
    assert.equal(browser.withoutWidgetTags(code), code);
  }
  // After a block has closed, prose is prose again; other tags are never touched.
  assert.equal(browser.withoutWidgetTags("```\n<icon/>\n```\n<badge>Done</badge> with <b>care</b> and <badges>"), "```\n<icon/>\n```\nDone with <b>care</b> and <badges>");
});

test("a fence the page leaves open does not hold up a reply that has finished", { timeout: 30_000 }, async () => {
  const streamSeqBefore = browser.__setStreamForTest(null);
  // Both copies as recorded: the summary's own code block closed the page's
  // fence early, so the page is left with three fence lines.
  const written = "```onflip\ntool: done\nsummary: |\n  Ran it.\n\n  Output:\n  ```text\n  1\n  2\n  ```\n\n  Exit code: 0 (success).\n```";
  const drawn = "````onflip\ntool: done\nsummary: |\n  Ran it.\n\n  Output:\n  ```text\n  1\n  2\n````\n\nExit code: 0 (success).";
  browser.__setStreamForTest({ state: "done", text: written, endedAt: Date.now() });
  const started = Date.now();
  assert.equal(await waitOrError(windowedPage(() => drawn), streamSeqBefore), drawn);
  const took = Date.now() - started;
  assert.ok(took < 6_000, `accepted after ${took} ms`);
  assert.ok(took >= 1_500, "a page still drawing gets a moment to finish");
  browser.__setStreamForTest(null);
});

test("the usage limit ChatGPT states is read, with the time it lifts", () => {
  // The banner verbatim, at 14:58 local time.
  const now = new Date(2026, 8, 25, 14, 58, 10);
  const banner =
    "Files, images, and data analysis are unavailable until usage resets at 3:42 PM. Continue chatting with text only, or upgrade for more access. New chat Get Business";
  const read = browser.usageLimit(banner, now);
  assert.match(read.notice, /unavailable until usage resets at 3:42 PM/);
  assert.equal(read.seconds, 43 * 60 + 50);
  // Its other wording, and a 24-hour clock.
  assert.ok(browser.usageLimit("Responses will use another model until your limit resets after 7:48 PM.", now));
  assert.equal(secondsUntilClock("until usage resets at 15:42", now), 43 * 60 + 50);
  // A time already past today is tomorrow's.
  assert.equal(secondsUntilClock("resets at 2:00 PM", now), 23 * 3600 + 1 * 60 + 50);
  assert.equal(secondsUntilClock("resets at 12:15 AM", now), 9 * 3600 + 16 * 60 + 50);
  // No time, no number: the caller's default stands.
  assert.equal(secondsUntilClock("until usage resets soon", now), null);
  assert.equal(secondsUntilClock("at 25:61", now), null);
  // An ordinary page says nothing.
  assert.equal(browser.usageLimit("Ready when you are. Chat Work", now), null);
});
