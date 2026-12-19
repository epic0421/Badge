// @ts-check
// How the process answers a bad setting.
//
// `src/config.js` validates the environment the moment it is first imported, so a bad `PORT` throws
// while the module graph is still being assembled — before any `process.on("uncaughtException")`
// handler exists, and therefore outside the reach of the friendly startup path. The root `server.js`
// launcher exists for that one case: it defers the import so the throw is catchable, then prints one
// line and exits.
//
// Only a real child process can show this. In-process, the throw is just a rejected `import()` the
// test can catch; what matters is what the *operator* sees in `docker logs`, which is the child's
// stderr and exit code.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";

const ROOT = new URL("../../", import.meta.url).pathname;

/**
 * Runs `node server.js` with `settings` applied over a copy of the ambient environment.
 *
 * The ambient `PORT`/`HOST` are cleared first: the caller's environment is otherwise free to supply a
 * value that either masks the bad one under test or trips a different validation first.
 */
/** @param {Record<string, string | undefined>} settings */
function runServer(settings) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["server.js"], {
      cwd: ROOT,
      env: { ...process.env, PORT: undefined, HOST: undefined, ...settings },
    });

    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal, stderr }));
  });
}

test("a PORT outside the socket range exits with one line, not a stack", async () => {
  const { code, stderr } = await runServer({ PORT: "70000" });

  assert.equal(code, 1);
  assert.match(stderr, /^config error: PORT must be a whole number between 1 and 65535 \(got "70000"\)\.$/m);
  assertNoStack(stderr);
});

test("a fractional pool size exits with one line naming the setting", async () => {
  // The value the operator wrote is the thing they meant, so this is refused rather than rounded:
  // `CDN_CONNECTIONS=2.5` asks for two and a half sockets.
  const { code, stderr } = await runServer({ CDN_CONNECTIONS: "2.5" });

  assert.equal(code, 1);
  assert.match(stderr, /^config error: CDN_CONNECTIONS must be a whole number between 1 and 64 \(got "2\.5"\)\.$/m);
  assertNoStack(stderr);
});

test("a required setting set blank exits with one line saying how to fix it", async () => {
  // Blank is the more likely mistake of the two, because `cp .env.example .env` leaves the keys present
  // and an editor can empty a value without deleting the line.
  const { code, stderr } = await runServer({ HOST: "" });

  assert.equal(code, 1);
  assert.match(stderr, /^config error: HOST is set but empty\. Remove the line to use the default, or give it a value\.$/m);
  assertNoStack(stderr);
});

test("LOG_LEVEL=quiet does not hide a config error", async () => {
  // `quiet` suppresses even `error`, so a config error routed through the logger would leave a
  // container that exits with no output at all. The launcher writes to stderr directly for this reason.
  const { code, stderr } = await runServer({ LOG_LEVEL: "quiet", PORT: "0" });

  assert.equal(code, 1);
  assert.match(stderr, /config error: PORT must be a whole number between 1 and 65535 \(got "0"\)\./);
  assertNoStack(stderr);
});

/**
 * A raw Node stack is the thing being fixed, so its absence is the assertion. `Uncaught` and
 * `ERR_SOCKET_BAD_PORT` are the two shapes the failure took before the launcher existed: the former
 * from the import-time throw, the latter from `server.listen` if validation were ever removed.
 */
/** @param {string} stderr */
function assertNoStack(stderr) {
  assert.doesNotMatch(stderr, /^\s+at\s/m);
  assert.doesNotMatch(stderr, /Uncaught/);
  assert.doesNotMatch(stderr, /ERR_SOCKET_BAD_PORT/);
  assert.doesNotMatch(stderr, /throw new ConfigError/);
}
