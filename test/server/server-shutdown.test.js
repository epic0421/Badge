import { test } from "node:test";
import assert from "node:assert/strict";

import { startServer } from "../helpers/server.mjs";

test("shutdown stops accepting new connections while jobs unwind", async () => {
  const server = await startServer({ pageDelayMs: 2000 });
  try {
    const started = await fetch(`${server.origin}/add`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ links: ["https://medal.tv/u/exampleuser"] }),
    });
    assert.equal(started.status, 202);
    await new Promise((resolve) => setTimeout(resolve, 100));

    server.stop();
    // The signal handler closes the listener asynchronously. Poll for the refusal instead of
    // assuming the first request after `stop()` must already lose the connection race.
    let refused = false;
    for (let i = 0; i < 100; i += 1) {
      try {
        await fetch(`${server.origin}/queue`);
      } catch {
        refused = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(refused, "a new connection must be refused while the running job unwinds");
  } finally {
    server.stop();
    await new Promise((resolve) => setTimeout(resolve, 3500));
  }
});
