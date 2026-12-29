// Runs the real server in a child process, so a browser test can drive the page end to end.
//
// It's a child rather than an import for one practical reason: `server.js` listens on the process's
// event loop and installs signal handlers, so importing it into a test file leaves `node --test` with
// a socket it never closes and a run that hangs. Spawning it the way the app is really run —
// `node server.js`, with the environment deciding the port and the data folder — costs one process and
// shuts down cleanly with a signal.
//
// Nothing is stubbed on the server's side: the routes, the queue store and the access checks are the
// ones that ship. Only Medal is fake, and `fake-medal.mjs` is what replaces it.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { freePort } from "./browser.mjs";

const ROOT = path.resolve(import.meta.dirname, "../..");

/**
 * Starts Badge on a free loopback port with a throwaway data folder and a fake Medal.
 * Resolves to `{ origin, dataDir, outputDir, stop }`.
 */
export async function startServer({ clips, pageDelayMs } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "badge-browser-"));
  // A save writes real files, so it needs a folder of its own that a test can point at and throw away.
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), "badge-browser-out-"));
  const port = await freePort();

  const child = spawn(process.execPath, ["--import", "./test/helpers/fake-medal.mjs", "server.js"], {
    cwd: ROOT,
    stdio: "ignore",
    env: {
      ...process.env,
      DATA_DIR: dataDir,
      OUTPUT_DIR: outputDir,
      PORT: String(port),
      HOST: "127.0.0.1",
      // A page load is a dozen requests per poll cycle; at the default level the run log drowns.
      LOG_LEVEL: "error",
      // The rate limiter is off. A browser test drives the server as hard as it can on purpose, and a
      // ceiling it happens to trip would fail the test for a reason the test isn't about. The limiter
      // has its own tests (test/server/rate-limit.test.js); what these test is the page.
      RATE_LIMIT_PER_SECOND: "0",
      ...(clips === undefined ? {} : { FAKE_MEDAL_CLIPS: String(clips) }),
      ...(pageDelayMs === undefined ? {} : { FAKE_MEDAL_PAGE_DELAY_MS: String(pageDelayMs) }),
    },
  });

  const origin = `http://127.0.0.1:${port}`;
  const exited = new Promise((_, reject) => child.once("exit", (code) => reject(new Error(`server exited (${code})`))));
  // `listen` is asynchronous, so the first request can race the bind. Polling the cheapest endpoint is
  // what tells us the socket is really there.
  await Promise.race([
    (async () => {
      for (let i = 0; i < 200; i += 1) {
        try {
          const res = await fetch(`${origin}/queue`);
          if (res.ok) return;
        } catch {
          /* not bound yet */
        }
        await sleep(50);
      }
      throw new Error("server never came up");
    })(),
    exited,
  ]);

  const cleanup = () => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(outputDir, { recursive: true, force: true });
  };
  return {
    origin,
    dataDir,
    outputDir,
    stop() {
      child.kill("SIGTERM");
      // The signal handler exits on its own; this only catches a server that ignored it.
      const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
      child.once("exit", () => {
        clearTimeout(timer);
        cleanup();
      });
      if (child.exitCode !== null || child.signalCode !== null) {
        clearTimeout(timer);
        cleanup();
      }
    },
  };
}
