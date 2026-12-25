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
    await assert.rejects(
      () => fetch(`${server.origin}/queue`),
      "a new connection must be refused while the running job unwinds",
    );
  } finally {
    server.stop();
    await new Promise((resolve) => setTimeout(resolve, 3500));
  }
});
