"use strict";

/**
 * DeepSeek refuses with status 200, and OnFlip has to hear it.
 *
 * Measured live on 25 December 2026, on an account that had answered an hour
 * before: the answer request came back in half a second, 200, as JSON rather
 * than an event stream, saying CHALLENGE_REQUIRED, with "Please verify you're
 * human to continue." on the page. OnFlip read only statuses of 400 and up
 * and knew only the words "verify you are human", so it sat in silence for
 * ninety seconds and then sent the message again.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");

const deepseek = require("../dist/providers/deepseek/browser");
const { classifyFailure, isResumableFailure } = require("../dist/chatgpt/backoff");

const CHALLENGE = JSON.stringify({
  code: 40303,
  msg: "CHALLENGE_REQUIRED",
  data: { provider: "hcaptcha", challenge_id: "00000000-0000-4000-8000-000000000000", extras: { rqdata: "v2:…" } },
  toast: null,
});
const envelope = (biz_code, biz_msg) => JSON.stringify({ code: 0, msg: "", data: { biz_code, biz_msg, biz_data: null } });
const URL_ANSWER = "https://chat.deepseek.com/api/v0/chat/completion";

test("the human check is recognised in the answer's own response", () => {
  const refused = deepseek.answerRefusal(CHALLENGE);
  assert.equal(refused.code, "human-check");
  // It says who has to act and where, and does not print the service's code at them.
  assert.match(refused.message, /check that you're human/);
  assert.match(refused.message, /Open the service/);
  assert.doesNotMatch(refused.message, /40303|CHALLENGE_REQUIRED/);
});

test("it is never sent again, by a retry or by an automatic resume, and leaves no pause behind", () => {
  const { message, code } = deepseek.answerRefusal(CHALLENGE);
  const verdict = classifyFailure(message, code);
  assert.equal(verdict.kind, "fatal");
  // A pause would refuse the first message after the person passed the check.
  assert.equal(verdict.seconds, 0);
  assert.equal(isResumableFailure(message, code), false);
});

test("DeepSeek's other refusals in a 200 keep their own meaning", () => {
  assert.equal(deepseek.answerRefusal(JSON.stringify({ code: 40003, msg: "Authorization Failed (invalid token)", data: null })).code, "signed-out");
  assert.equal(deepseek.answerRefusal(envelope(7, "rate limit reached")).code, "throttled");
  const other = deepseek.answerRefusal(envelope(5, "invalid chat session id"));
  assert.equal(other.code, "service-error");
  assert.match(other.message, /invalid chat session id \(code 5\)/);
});

test("an answer, and anything that is not DeepSeek's envelope, is not a refusal", () => {
  assert.equal(deepseek.answerRefusal(envelope(0, "")), null);
  assert.equal(deepseek.answerRefusal('event: ready\ndata: {"response_message_id":2}\n\n'), null);
  for (const body of ["", "null", "[]", "42", '"text"', "<html></html>", "{}", '{"code":"40303"}']) {
    assert.equal(deepseek.answerRefusal(body), null, body);
  }
});

test("the page's words are known in both spellings, and a reply about them is not", () => {
  for (const line of [
    "Please verify you're human to continue.",
    "Please verify you’re human to continue.",
    "Verify you are human",
    "Verify that you are a human",
    "One more step before you proceed...",
    "Подтвердите, что вы не робот",
  ]) {
    assert.equal(deepseek.matchServiceMessage(`New chat\n${line}\nDeepThink`)?.code, "human-check", line);
  }
  assert.equal(
    deepseek.matchServiceMessage(
      "The form in app/signup/page.tsx has no protection against scripts at all, so I would add a step that asks people to verify you're human before the account is created, and cover it with a test that posts without one."
    ),
    null
  );
  assert.equal(deepseek.matchServiceMessage("Humans verify the build by hand today."), null);
});

const response = (over) => ({
  url: () => URL_ANSWER,
  status: () => 200,
  headers: () => ({ "content-type": "application/json" }),
  text: async () => CHALLENGE,
  ...over,
});
const settle = () => new Promise((r) => setImmediate(r));

test("the watcher hands the refusal to the send that is waiting, and only to that one", async () => {
  const ctx = new EventEmitter();
  deepseek.watchAnswers(ctx);
  const sentAt = Date.now();
  ctx.emit("request", { url: () => URL_ANSWER });
  assert.equal(deepseek.answerFailureSince(sentAt), null);
  ctx.emit("response", response());
  await settle();
  assert.equal(deepseek.answerFailureSince(sentAt).code, "human-check");
  assert.equal(deepseek.answerFailureSince(Date.now() + 1_000), null, "a later send is not refused by it");
  // The next message starts clean.
  ctx.emit("request", { url: () => URL_ANSWER });
  assert.equal(deepseek.answerFailureSince(sentAt), null);
});

test("a streaming answer's body is left unread, and other requests are not listened to", async () => {
  const ctx = new EventEmitter();
  deepseek.watchAnswers(ctx);
  let read = 0;
  const text = async () => (read++, CHALLENGE);
  ctx.emit("response", response({ headers: () => ({ "content-type": "text/event-stream; charset=utf-8" }), text }));
  ctx.emit("response", response({ url: () => "https://chat.deepseek.com/api/v0/chat/status", text }));
  await settle();
  assert.equal(read, 0);
  assert.equal(deepseek.answerFailureSince(0), null);
});
