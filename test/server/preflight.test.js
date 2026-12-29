import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

import { folderWarnings } from "../../src/preflight.js";
import { HEALTH_PATH } from "../../src/routes/health.js";

/** Where `server.js` lives, for the child process below to run in. */
const APP_DIR = new URL("../../", import.meta.url).pathname;

// The checks are exercised through `folderWarnings`, which takes the paths outright, rather than
// through `preflightWarnings`, which reads them from `config.js`. Configuration is read once when that
// module is first imported, so a test that tried to point it at a throwaway path would be fighting
// the module cache for the whole suite — and the interesting cases (a file where a folder should be)
// need paths the real configuration can never have.
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "badge-preflight-"));

/**
 * Everything except one case is reproducible portably. A folder that exists but isn't writable needs
 * a non-root process, because root ignores the mode bits and `access(W_OK)` answers "yes" to a 0555
 * directory — so the assertion below is skipped rather than run-and-pass-for-the-wrong-reason when the
 * suite happens to run as root (in CI it doesn't: runners are uid 1000/1001).
 */
test("two ordinary folders produce no warning, and a missing one is created", () => {
  const out = path.join(ROOT, "case1-out");
  const data = path.join(ROOT, "case1-data");

  assert.deepEqual(folderWarnings([["download folder", out], ["state folder", data]]), [], "a folder the app can make and write is not a problem");
  assert.ok(fs.statSync(out).isDirectory(), "a missing OUTPUT_DIR is created, not complained about");
  assert.ok(fs.statSync(data).isDirectory());
});

test("a file sitting where a folder should be is named, in one sentence", () => {
  const blocker = path.join(ROOT, "case2-blocker");
  fs.writeFileSync(blocker, "a file where a folder needs to be");

  const warnings = folderWarnings([["download folder", blocker]]);
  assert.equal(warnings.length, 1, warnings.join(" | "));
  assert.match(warnings[0], /download folder .* is a file, not a folder/);
  // The point of the whole file: a person reading `docker logs` should not need a stack trace.
  assert.doesNotMatch(warnings[0], /Error|at .*\.js/, warnings[0]);
});

test("a state folder that is a file names DATA_DIR in the remedy", () => {
  const blocker = path.join(ROOT, "case3-state-blocker");
  fs.writeFileSync(blocker, "x");
  const warnings = folderWarnings([["state folder", blocker]]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /state folder .* DATA_DIR/);
});

test("both folders being wrong gives two sentences, one per folder", () => {
  const outBlocker = path.join(ROOT, "case3-out");
  const dataBlocker = path.join(ROOT, "case3-data");
  fs.writeFileSync(outBlocker, "x");
  fs.writeFileSync(dataBlocker, "x");

  const warnings = folderWarnings([
    ["download folder", outBlocker],
    ["state folder", dataBlocker],
  ]);
  assert.equal(warnings.length, 2, warnings.join(" | "));
  assert.match(warnings.join("\n"), /download folder/);
  assert.match(warnings.join("\n"), /state folder/);
});

test("a folder nested under a file reports the failure rather than throwing", () => {
  // What `OUTPUT_DIR` looks like when someone points it inside a regular file. The preflight has to
  // say so and move on, not throw on the way to the first log line.
  const blocker = path.join(ROOT, "case4-blocker");
  fs.writeFileSync(blocker, "x");

  const warnings = folderWarnings([["download folder", path.join(blocker, "downloads")]]);
  assert.equal(warnings.length, 1, warnings.join(" | "));
  assert.match(warnings[0], /download folder .* could not be created/);
});

// The case the Docker smoke test covers from the outside, checked from the inside: a bind mount that
// Compose created as root while the app runs as uid 1000. Mode 0555 (r-x for the owner, nothing for
// anyone else) is the closest portable stand-in — no bit grants write, so the answer doesn't depend on
// whether the process happens to own the folder.
const AS_ROOT = process.getuid?.() === 0;
test("a folder that exists but denies write is named, with the uid to fix", {
  // root ignores the mode bits, so under root `access(W_OK)` answers "yes" to a 0555 directory and the
  // assertion would pass for the wrong reason. CI runs as uid 1000/1001, so it runs there.
  skip: AS_ROOT ? "running as root, which ignores the mode bits" : false,
}, () => {
  const readonly = path.join(ROOT, "case5-readonly");
  fs.mkdirSync(readonly);
  fs.chmodSync(readonly, 0o555);
  try {
    const warnings = folderWarnings([["download folder", readonly]]);
    assert.equal(warnings.length, 1, warnings.join(" | "));
    assert.match(warnings[0], /download folder .* is not writable by this process \(uid \d+\)/);
    // The sentence has to carry the uid, because the fix is a `chown` or a `PUID=` and the reader
    // needs to know which user to name in it.
    assert.match(warnings[0], /chown|PUID/, warnings[0]);
    assert.doesNotMatch(warnings[0], /Error|at .*\.js|EACCES/, warnings[0]);
  } finally {
    fs.chmodSync(readonly, 0o755);
  }
});

test("a directory without search permission is named, not reported ready", {
  skip: AS_ROOT || process.platform === "win32" ? "requires POSIX mode-bit semantics" : false,
}, () => {
  const unsearchable = path.join(ROOT, "case5-unsearchable");
  fs.mkdirSync(unsearchable);
  fs.chmodSync(unsearchable, 0o222);
  try {
    const warnings = folderWarnings([["download folder", unsearchable]]);
    assert.equal(warnings.length, 1, warnings.join(" | "));
    assert.match(warnings[0], /download folder .* is not writable by this process/);
  } finally {
    fs.chmodSync(unsearchable, 0o755);
  }
});

/**
 * The Docker case, end to end: a root-owned bind mount the app can't write.
 *
 * `folderWarnings` above proves the sentence is right. This proves the two things that actually decide
 * whether an operator gets a usable container: the server still comes up, and the warning is in the
 * log. It warns rather than exits on purpose — a server that can't write its clips can still serve its
 * page, still answer `/healthz`, and still let you fix the mount, whereas exiting turns a fixable
 * misconfiguration into a restart loop.
 *
 * Skipped as root for the same reason as the case above: `access(W_OK)` can't fail for uid 0, so the
 * child would start silently and the assertion would pass for the wrong reason.
 */
test("an unwritable OUTPUT_DIR warns in the log and the server still answers", {
  skip: AS_ROOT ? "running as root, which ignores the mode bits" : false,
}, async () => {
  const unwritable = path.join(ROOT, "case6-mount");
  fs.mkdirSync(unwritable);
  fs.chmodSync(unwritable, 0o555);

  const port = await freePort();
  const child = spawn(process.execPath, ["server.js"], {
    cwd: APP_DIR,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      LOG_LEVEL: "warn",
      OUTPUT_DIR: unwritable,
      // The state folder must stay writable, or this test would report two warnings and be checking
      // the wrong one.
      DATA_DIR: path.join(ROOT, "case6-state"),
    },
  });

  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  try {
    const origin = `http://127.0.0.1:${port}`;
    const died = new Promise((_, reject) =>
      child.once("exit", (code) => reject(new Error(`server exited early (${code})\n${stderr}`))),
    );
    await Promise.race([
      (async () => {
        for (let i = 0; i < 200; i += 1) {
          try {
            if ((await fetch(`${origin}${HEALTH_PATH}`)).ok) return;
          } catch {
            /* not bound yet */
          }
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        throw new Error(`server never came up\n${stderr}`);
      })(),
      died,
    ]);

    assert.match(stderr, /download folder .* is not writable by this process/, stderr);
    // One sentence, not a stack: this line is the whole product of the preflight.
    assert.doesNotMatch(stderr, /EACCES|at .*\.js.*\n\s+at /, stderr);
  } finally {
    fs.chmodSync(unwritable, 0o755);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await new Promise((resolve) => child.once("exit", resolve));
    }
  }
});

/** An unused port, so parallel test files can't collide. */
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = /** @type {import("node:net").AddressInfo} */ (probe.address());
      probe.close(() => resolve(port));
    });
  });
}
