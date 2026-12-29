import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "badge-guest-budget-"));
process.env.DATA_DIR = dataDir;
const { apiGet, createSession, releaseSession } = await import("../../src/medal/guest-session.js");

test("the guest budget counts physical retries and rotates before the next request", async () => {
  const original = globalThis.fetch;
  let signups = 1;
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
      authUsed.push(options?.headers?.["x-authentication"]);
      return authUsed.length === 1
        ? new Response("busy", { status: 503 })
        : new Response("ok", { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };
  try {
    const session = createSession();
    session.token = "guest1,key";
    session.used = 11;
    const response = await apiGet("content", session);
    assert.equal(response.status, 200);
    assert.deepEqual(authUsed, ["guest1,key", "guest2,key"], "the retry must not spend a thirteenth request on the old guest");
    assert.equal(session.used, 1, "the replacement guest starts with one physical request");
    releaseSession(session);
  } finally {
    globalThis.fetch = original;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
