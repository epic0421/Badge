import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "badge-guest-file-security-"));
process.env.DATA_DIR = dataDir;
const { apiGet, createSession, releaseSession } = await import("../../src/medal/guest-session.js?file-security=1");

test("a guest-cache symlink is replaced without touching its target", async () => {
  const guestFile = path.join(dataDir, "badge-guest.json");
  const target = path.join(dataDir, "target.txt");
  fs.writeFileSync(target, "safe");
  fs.symlinkSync(target, guestFile);

  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/api/users")) {
      return new Response(JSON.stringify({ auth: { userId: "fresh", key: "key" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("ok", { status: 200 });
  };

  try {
    const session = createSession();
    assert.equal((await apiGet("content", session)).status, 200);
    releaseSession(session);

    assert.equal(fs.readFileSync(target, "utf8"), "safe");
    assert.equal(fs.lstatSync(guestFile).isSymbolicLink(), false);
    assert.equal(fs.statSync(guestFile).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(fs.readFileSync(guestFile, "utf8")), [
      { userId: "fresh", key: "key", used: 1 },
    ]);
  } finally {
    globalThis.fetch = original;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
