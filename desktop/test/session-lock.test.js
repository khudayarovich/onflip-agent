"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const cp = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { once } = require("node:events");

const DIST = path.join(__dirname, "..", "dist", "engine", "session-lock.js");
const needsBuild = fs.existsSync(DIST) ? false : "desktop/dist is not built";

/** Takes the lock, says whether it got it, and holds it until its stdin closes. */
function childCode(id) {
  return `
    const lock = require(${JSON.stringify(DIST)});
    const ok = lock.claimSessionLock(${JSON.stringify(id)});
    console.log(JSON.stringify({ ok, file: lock.sessionLockFile(${JSON.stringify(id)}) }));
    process.stdin.resume();
    process.stdin.on("end", () => {
      if (ok) lock.releaseSessionLock(${JSON.stringify(id)});
    });
  `;
}

test("provider session locks live beside that provider's sessions", { skip: needsBuild }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "onflip-locks-"));
  try {
    const result = cp.spawnSync(process.execPath, ["-e", childCode("provider")], {
      encoding: "utf8",
      env: { ...process.env, ONFLIP_CONFIG_DIR: dir, ONFLIP_PROVIDER: "qwen" },
    });
    assert.equal(result.status, 0, result.stderr);
    const line = JSON.parse(result.stdout.trim());
    assert.equal(line.ok, true);
    assert.equal(
      path.normalize(line.file),
      path.join(dir, "providers", "qwen", "sessions", "provider.lock")
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("only one process can acquire a live session lock", { skip: needsBuild }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "onflip-locks-"));
  const env = { ...process.env, ONFLIP_CONFIG_DIR: dir, ONFLIP_PROVIDER: "deepseek" };
  try {
    // Held until told, not for half a second: with the machine busy the
    // second process took three seconds to start, and found the lock
    // released, which read as two processes holding it.
    const first = cp.spawn(process.execPath, ["-e", childCode("shared")], {
      encoding: "utf8",
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const exited = once(first, "exit");
    const [chunk] = await once(first.stdout, "data");
    assert.equal(JSON.parse(String(chunk).trim()).ok, true);

    const claim = () => {
      const child = cp.spawnSync(process.execPath, ["-e", childCode("shared")], { encoding: "utf8", env });
      assert.equal(child.status, 0, child.stderr);
      return JSON.parse(child.stdout.trim()).ok;
    };
    assert.equal(claim(), false);
    first.stdin.end();
    await exited;
    assert.equal(claim(), true, "a released lock is free again");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
