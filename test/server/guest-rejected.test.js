import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Isolate the process-global guest pool so this test starts with no saved guests.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "badge-rejected-guest-"));
process.env.DATA_DIR = dataDir;
const { apiGet, createSession, releaseSession } = await import("../../src/medal/guest-session.js");

test("a finally rejected guest is not recycled into the pool", async () => {
  const original = globalThis.fetch;
  let signups = 0;
  let contentCalls = 0;
  const authUsed = [];
  globalThis.fetch = async (url, options = {}) => {
    const href = String(url);
    if (href.endsWith("/api/users")) {
      signups += 1;
      return new Response(JSON.stringify({ auth: { userId: `guest${signups}`, key: "key" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (href.endsWith("/api/content")) {
      contentCalls += 1;
      authUsed.push(options?.headers?.["x-authentication"]);
      // The initial request plus twenty rotations exhaust the rotation budget.
      if (contentCalls <= 21) return new Response("rejected", { status: 401 });
      return new Response("ok", { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };
  try {
    const session = createSession();
    assert.equal((await apiGet("content", session)).status, 401);
    releaseSession(session);

    const next = createSession();
    assert.equal((await apiGet("content", next)).status, 200);
    releaseSession(next);

    assert.equal(signups, 22, "the next walk must sign up rather than reuse the rejected token");
    assert.equal(contentCalls, 22, "the rejected token must not receive another request");
    assert.equal(authUsed.at(-1), "guest22,key");
  } finally {
    globalThis.fetch = original;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
