"use strict";

/**
 * Drive the real ChatGPT driver, in a real browser, against copies of the page.
 *
 *   npm run build && npm run check:page
 *   node scripts/check-chatgpt-page.js [part of a case's name]
 *
 * The suite tests the in-page programs on a hand-built DOM, which cannot say
 * what a browser makes of a hidden composer, a textarea, a send control that
 * appears with the text, or a block whose lines are not all drawn. This can.
 * Nothing leaves the machine: chatgpt.com is answered from this file, so no
 * account is needed and no message is sent.
 *
 * The markup is the structure of the real pages with invented words: the
 * signed-in page as reported between October and December 2026, and the light
 * page signed-out visitors get, captured on 2026-12-25. It is a copy, so a
 * pass says OnFlip handles the page as it was then. Whether ChatGPT still
 * serves that page is what "Check the page" in Settings answers.
 *
 * Not part of `npm test`: it needs a browser. ONFLIP_DIST points it at
 * another build, which is how a fix is shown to be one.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRequire } = require("node:module");
const assert = require("node:assert/strict");

const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "onflip-check-page-"));
process.env.ONFLIP_CONFIG_DIR = configDir;
const dist = path.resolve(process.env.ONFLIP_DIST || path.join(__dirname, "..", "dist"));
// The driver's own copy of Playwright, not this repository's. A packaged app
// carries its own, and patching the wrong one launched a browser that was not
// cut off from the network.
const { chromium } = createRequire(path.join(dist, "chatgpt", "browser-client.js"))("playwright");
const browser = require(path.join(dist, "chatgpt", "browser-client"));

/**
 * No name resolves in these browsers, so a page this file fails to answer is
 * an error and not a visit to the real one. It was, once: the first version
 * of the signed-out cases never installed its answers, and asked chatgpt.com.
 */
const OFFLINE = ["--host-resolver-rules=MAP * ~NOTFOUND"];

const TICKS = "```";
/** What the model is taken to have written, for a page to draw in its own way. */
const FILE = Array.from({ length: 120 }, (_, i) => `  line ${i + 1}`);
const CALL = ["tool: write", "path: a.txt", "content: |", ...FILE];
const BLOCK = [`${TICKS}onflip`, ...CALL, TICKS].join("\n");

// --- the signed-in page ------------------------------------------------------

/**
 * `reply` is the body of a function (turn, draw, wait) that plays ChatGPT:
 * `turn` is the exchange it has just added, `draw` holds helpers.
 */
function signedInPage(reply) {
  return `<!doctype html><html><body>
  <nav><a href="/c/1">Chess game</a><a href="/c/2">Rate limit handling</a></nav>
  <main id="home"><div style="visibility:hidden">
    <form><div role="textbox" contenteditable="true" aria-label="Ask ChatGPT" data-composer-markdown></div>
      <button type="button" aria-label="Stop" style="display:none">s</button></form>
  </div></main>
  <main><div id="thread">
    ${exchange("What is a rate limit?", `<div data-chatgpt-selection-message-id="m0">${part("<p>Too many requests in a minute: slow down and try again.</p>")}</div>`, "complete")}
  </div>
  <form id="live" onsubmit="return false">
    <input type="file" accept="image/*,video/*" multiple aria-label="Add photos">
    <input type="file" multiple aria-label="Attach files">
    <div id="box" role="textbox" contenteditable="true" aria-label="Ask ChatGPT" data-composer-markdown style="min-height:20px;white-space:pre-wrap"></div>
    <button type="button" aria-label="Select ChatGPT model">Luna</button>
    <button id="stop" type="button" aria-label="Stop" style="display:none">stop</button>
    <button id="voice" type="button" aria-label="Start Voice">voice</button>
    <button id="send" type="submit" aria-label="Send" style="display:none">send</button>
  </form></main>
  <script>
    const box = document.getElementById("box"), send = document.getElementById("send"), stop = document.getElementById("stop");
    const show = (el, on) => { el.style.display = on ? "" : "none"; };
    let working = false;
    const refresh = () => {
      const some = box.innerText.trim().length > 0;
      show(send, some && !working); show(document.getElementById("voice"), !some && !working); show(stop, working);
    };
    // The live editor takes pasted text itself; so does this one.
    box.addEventListener("paste", (e) => { e.preventDefault(); document.execCommand("insertText", false, e.clipboardData.getData("text/plain")); });
    box.addEventListener("input", refresh);
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const thread = document.getElementById("thread");
    let n = 0;
    async function go() {
      const said = box.innerText; box.innerHTML = ""; working = true; refresh(); n++;
      const holder = document.createElement("div");
      holder.innerHTML = ${JSON.stringify(exchange("", "", "in_progress"))};
      const turn = holder.firstElementChild;
      turn.querySelector("[data-user-message-bubble]").textContent = said;
      thread.appendChild(turn);
      const state = turn.querySelector("[data-talvt-turn-state]");
      const draw = {
        answer: turn.querySelector("[data-answer]"),
        done: () => { state.setAttribute("data-talvt-turn-state", "complete"); working = false; refresh(); },
      };
      await wait(300);
      await (async (turn, draw, wait) => { ${reply} })(turn, draw, wait);
    }
    send.addEventListener("click", go);
  </script></body></html>`;
}

function exchange(said, answer, state) {
  return `<div data-turn-key="t"><div data-talvt-turn-state="${state}"><div data-turn-transcript>
    <div><h4>You said:</h4><div data-chatgpt-search-unit-key="0:0:user">
      <div data-user-message-bubble="true">${said}</div></div></div>
    <div><h4 data-conversation-role="assistant">ChatGPT said:</h4><div data-answer>${answer}</div></div>
  </div></div></div>`;
}

function part(html, tone) {
  return `<div data-markdown-text-style="assistant-message"${tone ? ` data-markdown-text-tone="${tone}"` : ""}>${html}</div>`;
}

/** A block as CodeMirror draws it: `drawn` lines at the top and bottom, a gap between. */
function codeMirror(lines, drawn = lines.length) {
  const line = (l) => `<div class="cm-line">${l || "<br>"}</div>`;
  const body =
    drawn >= lines.length
      ? lines.map(line).join("")
      : lines.slice(0, drawn).map(line).join("") +
        `<div class="cm-gap" style="height:900px"></div>` +
        lines.slice(-drawn).map(line).join("");
  return `<div data-code-block="true"><div><span data-markdown-copy="exclude">onflip</span><button>Copy</button></div>
    <div class="cm-editor"><div class="cm-scroller"><div class="cm-gutters"><div>1</div></div>
    <div class="cm-content" contenteditable="false">${body}</div></div></div></div>`;
}

const js = JSON.stringify;

// --- the light page ----------------------------------------------------------

const LIGHT_PAGE = `<!doctype html><html><body>
  <ol data-conversation-transcript></ol>
  <form onsubmit="return false">
    <textarea id="mobile-composer-prompt" data-mobile-composer-prompt aria-label="Chat with ChatGPT"></textarea>
    <button data-composer-submit type="submit" aria-label="Send message" disabled>go</button>
  </form>
  <script>
    const box = document.querySelector("textarea"), go = document.querySelector("[data-composer-submit]");
    const list = document.querySelector("ol");
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    let working = false;
    box.addEventListener("input", () => { go.disabled = !box.value.trim(); });
    go.addEventListener("click", async () => {
      if (working) { document.title = "STOPPED"; return; }
      const said = box.value; box.value = ""; working = true; go.setAttribute("aria-label", "Stop generating");
      const user = document.createElement("li");
      user.setAttribute("data-message-role", "user"); user.id = "u";
      user.innerHTML = '<div data-user-message-bubble=""></div>';
      user.firstChild.textContent = said; list.appendChild(user);
      await wait(400);
      const row = document.createElement("li");
      row.setAttribute("data-message-role", "assistant"); row.id = "a";
      row.innerHTML = '<h4 data-message-attribution="">ChatGPT said:</h4><div data-assistant-markdown="" data-assistant-markdown-root=""><section><p>Here it is.</p></section></div>';
      list.appendChild(row);
      await wait(900);
      row.setAttribute("data-message-complete", ""); working = false;
      go.setAttribute("aria-label", "Send message"); go.disabled = true;
      await wait(300);
      const code = document.createElement("div");
      code.innerHTML = '<span data-message-content-controls=""><button>Copy</button></span><div><span>onflip</span></div><pre><code data-code-language="onflip"></code></pre>';
      code.querySelector("code").textContent = ${js(CALL.join("\n"))};
      row.querySelector("section").appendChild(code);
    });
  </script></body></html>`;

// --- the cases ---------------------------------------------------------------

/** Long enough that a bigger message than a word is exercised, with every kind of line. */
const MESSAGE = Array.from({ length: 40 }, (_, i) => `Line ${i + 1}: keep "quotes", $dollars and\ttabs`).join("\n");

const CASES = [
  {
    name: "a hidden copy of the composer and an idle Stop button are not the page",
    page: signedInPage(`draw.answer.innerHTML = ${js(part("<p>Hello there, this is the answer.</p>"))}; await wait(500); draw.done();`),
    expect: (reply) => assert.equal(reply, "Hello there, this is the answer."),
  },
  {
    name: "a reply drawn in several parts is read whole",
    page: signedInPage(`
      draw.answer.innerHTML = '<div data-response-body>' + ${js(part("<p>I will write the file.</p>"))} + '</div>';
      await wait(500);
      draw.answer.firstChild.insertAdjacentHTML("beforeend", ${js(part(codeMirror(CALL)))});
      await wait(200);
      draw.answer.firstChild.insertAdjacentHTML("beforeend", ${js(part("<p>That is all.</p>"))});
      draw.done();`),
    expect: (reply) => assert.equal(reply, `I will write the file.\n\n${BLOCK}\n\nThat is all.`),
  },
  {
    name: "status lines are not the answer, however long they stand still",
    page: signedInPage(`
      draw.answer.innerHTML = ${js(part("<p>Looking through the project files first.</p>", "tertiary"))};
      working = false; refresh(); await wait(8000);
      draw.answer.insertAdjacentHTML("beforeend", ${js(part("<p>The answer is 42, after a long look at everything.</p>", "primary"))});
      await wait(300); draw.done();`),
    expect: (reply) => assert.equal(reply, "The answer is 42, after a long look at everything."),
  },
  {
    name: "a first sentence is not the reply while the turn is being written",
    page: signedInPage(`
      draw.answer.innerHTML = ${js(part("<p>I will build this as a small page.</p>"))};
      working = false; refresh(); await wait(8000);
      draw.answer.firstChild.insertAdjacentHTML("beforeend", "<p>Here is the rest of it.</p>");
      await wait(300); draw.done();`),
    expect: (reply) => assert.equal(reply, "I will build this as a small page.\n\nHere is the rest of it."),
  },
  {
    name: "a block whose middle is not drawn is read from the editor",
    page: signedInPage(`
      draw.answer.innerHTML = ${js(part(codeMirror(CALL, 20)))};
      const text = ${js(CALL.join("\n"))};
      draw.answer.querySelector(".cm-content").cmTile = { root: { view: { state: { doc: { toString: () => text } } } } };
      await wait(300); draw.done();`),
    expect: (reply) => assert.equal(reply, BLOCK),
  },
  {
    name: "a block whose middle cannot be read is never offered as whole",
    page: signedInPage(`draw.answer.innerHTML = ${js(part(codeMirror(CALL, 20)))}; await wait(300); draw.done();`),
    expect: (reply) => {
      const { parseTurn } = require(path.join(dist, "agent", "protocol"));
      const turn = parseTurn(reply);
      assert.deepEqual(turn.calls ?? turn.toolCalls ?? [], [], "half a file must not be written");
      assert.ok(turn.malformed, "and the model is asked for it again");
      assert.ok(!/[\u0000\u0002]/.test(reply), "the reader's own marks must not leave it");
    },
  },
  {
    name: "the light page: one button for send and stop, and a plain textarea",
    page: LIGHT_PAGE,
    expect: (reply, title) => {
      assert.equal(reply, `Here it is.\n\n${BLOCK}`);
      assert.notEqual(title, "STOPPED", "the send control was pressed while it was the stop control");
    },
  },
];

// --- signed out ----------------------------------------------------------------

/**
 * chatgpt.com for a whole launch of the driver. Without a session it accepts,
 * a visit loads as the light page and is sent to the sign-in form a moment
 * later, as the real one is.
 */
const ACCEPTED = "a-session-this-page-accepts-0123456789";
const visits = { chat: 0, login: 0 };
async function serve(ctx) {
  await ctx.route("https://chatgpt.com/**", async (route) => {
    const url = new URL(route.request().url());
    const jar = await ctx.cookies("https://chatgpt.com/");
    const live = jar.some((k) => k.name.startsWith("__Secure-next-auth.session-token") && k.value === ACCEPTED);
    if (url.pathname === "/api/auth/session") {
      return route.fulfill({ contentType: "application/json", body: live ? '{"accessToken":"t"}' : "{}" });
    }
    if (route.request().resourceType() !== "document") return route.abort();
    const login = url.pathname.startsWith("/auth/login");
    visits[login ? "login" : "chat"]++;
    const body = login
      ? "<!doctype html><title>Log in</title><h1>Welcome back</h1><form><input type=email><button type=submit>Continue</button></form>"
      : live
        ? CASES[0].page
        : LIGHT_PAGE.replace("</body>", '<script>setTimeout(() => location.replace("/auth/login?next=%2F"), 900)</script></body>');
    return route.fulfill({ contentType: "text/html", body });
  });
}

const stored = (value) => [{ name: "__Secure-next-auth.session-token", value, domain: "chatgpt.com" }];
const SIGNED_OUT = [
  { name: "signed out with nothing stored: refused at once, before typing", cookies: [], refused: /not signed in/ },
  { name: "signed out and the stored session has expired: tried once, then refused", cookies: stored("an-expired-session-0123456789"), refused: /./ },
  { name: "signed out but the stored session still works: put back, and the message goes", cookies: stored(ACCEPTED) },
];

async function runSignedOut(c) {
  const started = Date.now();
  Object.assign(visits, { chat: 0, login: 0 });
  fs.rmSync(path.join(configDir, "browser-profile"), { recursive: true, force: true, maxRetries: 5 });
  try {
    // Sent again only when the agent loop would send again, and as often.
    const { classifyFailure } = require(path.join(dist, "chatgpt", "backoff"));
    let outcome;
    for (let attempt = 0; attempt < 3; attempt++) {
      outcome = await browser.sendViaBrowser(MESSAGE, c.cookies, { timeoutMs: 25_000 }).then(
        (reply) => ({ reply }),
        (error) => ({ error })
      );
      if (!outcome.error || classifyFailure(outcome.error.message, outcome.error.code).kind !== "retry") break;
    }
    assert.ok(visits.chat > 0, "the driver never asked this file for the page");
    if (c.refused) {
      assert.ok(outcome.error, `it was not refused: ${outcome.reply}`);
      assert.equal(outcome.error.code, "signed-out", outcome.error.message);
      assert.match(outcome.error.message, c.refused);
      assert.ok(visits.chat <= 4, `${visits.chat} chats were opened to find that out`);
      assert.ok(Date.now() - started < 20_000, "it took too long to say so");
    } else {
      if (outcome.error) throw outcome.error;
      CASES[0].expect(outcome.reply);
    }
    console.log(`ok    ${c.name} (${Date.now() - started} ms, ${visits.chat} chat and ${visits.login} sign-in loads)`);
    return true;
  } catch (e) {
    console.log(`FAIL  ${c.name} (${Date.now() - started} ms)\n      ${String(e.message).slice(0, 700)}`);
    return false;
  } finally {
    await browser.closeBrowser().catch(() => {});
  }
}

async function run(ctx, c) {
  const page = await ctx.newPage();
  const started = Date.now();
  try {
    await page.route("https://chatgpt.com/**", (route) =>
      route.request().resourceType() === "document"
        ? route.fulfill({ contentType: "text/html", body: c.page })
        : route.abort()
    );
    await page.goto("https://chatgpt.com/", { waitUntil: "domcontentloaded" });
    const reply = await browser.__sendForTest(page, MESSAGE, { timeoutMs: 25_000 });
    const got = await page.evaluate(() => {
      const all = document.querySelectorAll("[data-user-message-bubble]");
      return all[all.length - 1].textContent;
    });
    assert.equal(got.replace(/\s+/g, " ").trim(), MESSAGE.replace(/\s+/g, " ").trim(), "the message as typed");
    c.expect(reply, await page.title());
    console.log(`ok    ${c.name} (${Date.now() - started} ms, ${browser.takeReplyMeta()?.acceptedVia})`);
    return true;
  } catch (e) {
    console.log(`FAIL  ${c.name} (${Date.now() - started} ms)\n      ${String(e.message).slice(0, 700).replace(/\n/g, "\n      ")}`);
    return false;
  } finally {
    await page.close().catch(() => {});
  }
}

(async () => {
  const only = process.argv[2];
  const chosen = CASES.filter((c) => !only || c.name.includes(only));
  const signedOut = SIGNED_OUT.filter((c) => !only || c.name.includes(only));
  const app = await chromium
    .launch({ channel: "chrome", args: OFFLINE })
    .catch(() => chromium.launch({ channel: "msedge", args: OFFLINE }))
    .catch(() => chromium.launch({ args: OFFLINE }));
  const ctx = await app.newContext();
  let failed = 0;
  // One after another: the driver keeps one conversation at a time.
  for (const c of chosen) if (!(await run(ctx, c))) failed++;
  await app.close();
  // These run the driver's own launch on a profile, as the app does, with
  // chatgpt.com answered from here.
  browser.configureBrowser({ persistProfile: true });
  const launch = chromium.launchPersistentContext.bind(chromium);
  chromium.launchPersistentContext = async (dir, options) => {
    const own = await launch(dir, { ...options, args: [...(options?.args ?? []), ...OFFLINE] });
    await serve(own);
    return own;
  };
  for (const c of signedOut) if (!(await runSignedOut(c))) failed++;
  fs.rmSync(configDir, { recursive: true, force: true, maxRetries: 5 });
  const total = chosen.length + signedOut.length;
  console.log(failed ? `${failed} of ${total} failed` : `all ${total} passed`);
  process.exit(failed || !total ? 1 : 0);
})();
