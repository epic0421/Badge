import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "badge-rejected-cache-"));
const guestFile = path.join(dataDir, "badge-guest.json");
fs.writeFileSync(guestFile, JSON.stringify([{ userId: "cached", key: "key", used: 0 }]), { mode: 0o600 });
process.env.DATA_DIR = dataDir;

const json = (value) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });

test("a rejected cached token is persisted out of the pool and stays gone after reload", async () => {
  const original = globalThis.fetch;
  const controller = new AbortController();
  try {
    const first = await import("../../src/medal/guest-session.js?seed=1");
    globalThis.fetch = async (url) => {
      if (String(url).endsWith("/api/content")) {
        controller.abort();
        return new Response("rejected", { status: 401 });
      }
      return new Response("not found", { status: 404 });
    };
    const session = first.createSession();
    await assert.rejects(() => first.apiGet("content", session, { signal: controller.signal }));
    assert.deepEqual(JSON.parse(fs.readFileSync(guestFile, "utf8")), [], "the rejected token must not remain on disk");

    const second = await import("../../src/medal/guest-session.js?reload=1");
    const authUsed = [];
    globalThis.fetch = async (url, options = {}) => {
      const href = String(url);
      if (href.endsWith("/api/users")) return json({ auth: { userId: "fresh", key: "key" } });
      if (href.endsWith("/api/content")) {
        authUsed.push(options?.headers?.["x-authentication"]);
        return json({ ok: true });
      }
      return new Response("not found", { status: 404 });
    };
    const next = second.createSession();
    assert.equal((await second.apiGet("content", next)).status, 200);
    assert.deepEqual(authUsed, ["fresh,key"], "the reloaded pool must not reuse the rejected token");
    second.releaseSession(next);
  } finally {
    globalThis.fetch = original;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
