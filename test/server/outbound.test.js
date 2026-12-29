import { test } from "node:test";
import assert from "node:assert/strict";

import { DisallowedMedalRedirectError, fetchMedal } from "../../src/medal/outbound.js";
import { fetchWithRetry } from "../../src/medal/guest-session.js";

test("fetchMedal follows an allowed Medal redirect using manual hops", async () => {
  const original = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url, options) => {
    asked.push({ url: String(url), redirect: options?.redirect });
    if (String(url) === "https://medal.tv/start") {
      return new Response(null, { status: 302, headers: { location: "https://cdn.medal.tv/file.mp4" } });
    }
    return new Response("ok", { status: 200 });
  };
  try {
    const response = await fetchMedal("https://medal.tv/start");
    assert.equal(response.status, 200);
    assert.deepEqual(asked, [
      { url: "https://medal.tv/start", redirect: "manual" },
      { url: "https://cdn.medal.tv/file.mp4", redirect: "manual" },
    ]);
  } finally {
    globalThis.fetch = original;
  }
});

test("fetchMedal refuses an off-host redirect without fetching it", async () => {
  const original = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    return new Response(null, { status: 302, headers: { location: "https://evil.example/file.mp4" } });
  };
  try {
    await assert.rejects(() => fetchMedal("https://medal.tv/start"), DisallowedMedalRedirectError);
    assert.deepEqual(asked, ["https://medal.tv/start"]);
  } finally {
    globalThis.fetch = original;
  }
});

test("fetchMedal rejects an off-host initial URL before fetching", async () => {
  const original = globalThis.fetch;
  let asked = false;
  globalThis.fetch = async () => {
    asked = true;
    return new Response("ok");
  };
  try {
    await assert.rejects(() => fetchMedal("https://evil.example/"), DisallowedMedalRedirectError);
    assert.equal(asked, false);
  } finally {
    globalThis.fetch = original;
  }
});

test("medalOnly retries do not retry an off-host redirect", async () => {
  const original = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    return new Response(null, { status: 302, headers: { location: "https://evil.example/file.mp4" } });
  };
  try {
    await assert.rejects(
      () => fetchWithRetry("https://medal.tv/start", { medalOnly: true, retryDelays: [1] }),
      DisallowedMedalRedirectError,
    );
    assert.deepEqual(asked, ["https://medal.tv/start"]);
  } finally {
    globalThis.fetch = original;
  }
});

test("a cross-origin redirect strips authentication headers", async () => {
  const original = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url, options = {}) => {
    asked.push({ url: String(url), headers: new Headers(options.headers) });
    if (asked.length === 1) {
      return new Response(null, { status: 302, headers: { location: "https://cdn.medal.tv/file.mp4" } });
    }
    return new Response("ok");
  };
  try {
    await fetchMedal("https://medal.tv/api/content/x", {
      headers: new Headers({
        "x-authentication": "secret",
        authorization: "Bearer secret",
        cookie: "session=secret",
        "user-agent": "test",
      }),
    });
    assert.equal(asked[0].headers.get("x-authentication"), "secret");
    assert.equal(asked[1].headers.get("x-authentication"), null);
    assert.equal(asked[1].headers.get("authorization"), null);
    assert.equal(asked[1].headers.get("cookie"), null);
    assert.equal(asked[1].headers.get("user-agent"), "test");
  } finally {
    globalThis.fetch = original;
  }
});

test("a cross-origin redirect never resends a credentialed POST body", async () => {
  const original = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    return new Response(null, { status: 307, headers: { location: "https://cdn.medal.tv/file.mp4" } });
  };
  try {
    await assert.rejects(
      () => fetchMedal("https://medal.tv/api/users", {
        method: "POST",
        headers: { "content-type": "application/json", "x-authentication": "secret" },
        body: JSON.stringify({ password: "secret" }),
      }),
      DisallowedMedalRedirectError,
    );
    assert.deepEqual(asked, ["https://medal.tv/api/users"]);
  } finally {
    globalThis.fetch = original;
  }
});
