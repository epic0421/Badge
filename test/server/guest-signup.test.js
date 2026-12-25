import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// A rejected guest sign-up has to give its socket back.
//
// `fetchWithRetry` hands the final response back undrained — it retried everything it was going to
// retry, so the caller owns what's left. Every other site that discards such a response drains it;
// `createGuest` threw straight past that. It matters more here than anywhere else in the module:
// `apiGet` rotates through up to MAX_GUEST_ROTATIONS guests when it keeps getting throttled, and
// every rotation signs a fresh one up, so a sign-up endpoint that answers 4xx parks one socket per
// rotation until each body times out.

// A throwaway data folder with no cached guests in it, so the pool starts empty and the `apiGet`
// below is forced to sign one up rather than drawing a saved token.
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "badge-signup-data-"));

const { apiGet, createSession, releaseSession } = await import("../../src/medal/guest-session.js");

test("a rejected guest sign-up releases its socket instead of parking it", async () => {
  let cancelled = 0;
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes("/api/users")) {
      return new Response(
        new ReadableStream({
          cancel() {
            cancelled += 1;
          },
        }),
        { status: 403 },
      );
    }
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    await assert.rejects(() => apiGet("content?userId=1"), /guest sign-up was rejected \(HTTP 403\)/);
    assert.equal(cancelled, 1, "the rejected sign-up's body was cancelled, not left holding its socket");
  } finally {
    globalThis.fetch = original;
  }
});

test("a cancelled sign-up is recycled when its session is released", async () => {
  const original = globalThis.fetch;
  let releaseSignup = () => {};
  const gate = new Promise((resolve) => { releaseSignup = resolve; });
  let signups = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes("/api/users")) {
      signups += 1;
      await gate;
      return new Response(JSON.stringify({ auth: { userId: "guest", key: "key" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("ok", { status: 200 });
  };
  const session = createSession();
  const controller = new AbortController();
  try {
    const request = apiGet("content", session, { signal: controller.signal });
    controller.abort();
    releaseSession(session);
    releaseSignup();
    await assert.rejects(request);
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));

    const next = createSession();
    const response = await apiGet("content", next);
    assert.equal(response.status, 200);
    assert.equal(session.token, "", "a released session must not retain a late guest");
    assert.equal(signups, 1, "the recycled guest must be reused instead of signing up again");
    releaseSession(next);
  } finally {
    releaseSignup();
    globalThis.fetch = original;
  }
});
