import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { Readable } from "node:stream";

import { toClip, resolveLinks } from "../../src/medal/records.js";
import { handleResolve } from "../../src/routes/resolve.js";

const REAL = "https://cdn.medal.tv/mediac/1bbbbbbbbbbbbb.mp4?auth=exp=1~hmac=abc";
const STAND_IN = "https://cdn.medal.tv/assets/video/privacy-protected-guest-1080p.mp4";

/** A POST-shaped readable carrying `body`. */
function fakeRequest(body) {
  return Readable.from([typeof body === "string" ? body : JSON.stringify(body)]);
}

// ---- toClip: lazy marking ----

test("a disguised clip is handed over without a url, marked needsUrl", () => {
  const clip = toClip({
    poster: { displayName: "exampleuser" },
    contentTitle: "lag",
    category: { categoryName: "Rocket League" },
    created: "2026-12-05T03:09:22.336Z",
    contentUrl: STAND_IN,
    requireLogin: true,
    contentShareUrl: "https://medal.tv/clips/abc",
    thumbnailUrl: "https://cdn.medal.tv/t.jpg",
  });

  assert.equal(clip.url, "");
  assert.equal(clip.needsUrl, true);
  // Everything the user needs to recognise the clip still arrives immediately — that's the point.
  assert.equal(clip.title, "lag");
  assert.equal(clip.link, "https://medal.tv/clips/abc");
});

test("an ordinary clip keeps its url and is not marked", () => {
  const clip = toClip({
    poster: { displayName: "exampleuser" },
    contentUrl: REAL,
    contentShareUrl: "https://medal.tv/games/valorant/clips/abc",
  });

  assert.equal(clip.url, REAL);
  assert.equal(clip.needsUrl, undefined);
});

test("a disguised clip with no share url still gets a usable link", () => {
  // The share url is absent on exactly the clips we now keep, so without the fallback the
  // browser would have nothing to key dedup or its "open on Medal" link on.
  const clip = toClip({ contentId: "1aaaaaaaaaaaaa", requireLogin: true });
  assert.equal(clip.link, "https://medal.tv/clips/1aaaaaaaaaaaaa");
});

// ---- resolveLinks ----

/**
 * Stubs fetch so every clip page answers with a JSON-LD block naming `url`, and records the
 * clip ids that were asked for. This is the path a disguised clip takes: one whole page each.
 */
function stubClipPages(url = REAL) {
  const original = globalThis.fetch;
  const asked = [];

  globalThis.fetch = async (href) => {
    asked.push(href.match(/clips\/([^/?]+)/)?.[1] ?? "");
    const html = `<script type="application/ld+json">${JSON.stringify({
      "@type": "VideoObject",
      name: "lag",
      contentUrl: url,
    })}</script>`;
    return new Response(html, { status: 200, headers: { "content-type": "text/html" } });
  };

  return { asked, restore: () => (globalThis.fetch = original) };
}

test("resolveLinks answers once per link, keyed by the link it was given", async () => {
  const pages = stubClipPages();
  const links = ["https://medal.tv/clips/aaa", "https://medal.tv/games/valorant/clips/bbb"];
  const seen = [];

  try {
    await resolveLinks(links, (link, url) => seen.push({ link, url }));
  } finally {
    pages.restore();
  }

  assert.deepEqual(seen.map((s) => s.link).sort(), [...links].sort());
  assert.ok(seen.every((s) => s.url === REAL), "every link should resolve to the page's url");
});

test("resolveLinks stops pulling new links once aborted", async () => {
  const original = globalThis.fetch;
  let asked = 0;

  globalThis.fetch = async () => {
    asked++;
    // Slow enough that the pool cannot walk the whole list before the abort lands.
    await new Promise((resolve) => setTimeout(resolve, 20));
    return new Response("<html><body>nothing</body></html>", { status: 200 });
  };

  const controller = new AbortController();
  const links = Array.from({ length: 60 }, (_, i) => `https://medal.tv/clips/clip${i}`);
  const answered = [];

  try {
    const running = resolveLinks(links, (link, url) => answered.push({ link, url }), {
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 30);
    await running;
  } finally {
    globalThis.fetch = original;
  }

  assert.ok(asked < links.length, `aborted run still asked for ${asked} of ${links.length} pages`);
  // A page already paid for is still worth answering with.
  assert.ok(answered.length > 0, "an in-flight clip should still be answered");
});

// ---- POST /resolve ----

/** Runs `handleResolve` against a real socket and returns the status, headers and raw body. */
function callResolve(payload) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((request, response) => {
      handleResolve(request, response).catch(reject);
    });

    server.listen(0, "127.0.0.1", () => {
      const body = typeof payload === "string" ? payload : JSON.stringify(payload);
      const req = http.request(
        { host: "127.0.0.1", port: server.address().port, method: "POST", path: "/resolve",
          headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } },
        (response) => {
          let text = "";
          response.setEncoding("utf8");
          response.on("data", (chunk) => (text += chunk));
          response.on("end", () => {
            const { statusCode, headers } = response;
            server.close();
            resolve({ statusCode, headers, text });
          });
        }
      );
      req.on("error", (error) => {
        server.close();
        reject(error);
      });
      req.end(body);
    });
  });
}

test("/resolve rejects a body that isn't a list of links", async () => {
  for (const payload of [{ urls: [] }, { links: "x" }, { links: [1, 2] }, "nope"]) {
    const { statusCode } = await callResolve(payload);
    assert.equal(statusCode, 400, `${JSON.stringify(payload)} should be refused`);
  }
});

test("/resolve refuses more links than one request may carry", async () => {
  const links = Array.from({ length: 2001 }, (_, i) => `https://medal.tv/clips/c${i}`);
  const { statusCode, text } = await callResolve({ links });
  assert.equal(statusCode, 400);
  assert.match(text, /2000/);
});

test("/resolve streams one ndjson line per link, keyed by link", async () => {
  const pages = stubClipPages();
  let result;
  try {
    result = await callResolve({ links: ["https://medal.tv/clips/aaa", "https://medal.tv/clips/bbb"] });
  } finally {
    pages.restore();
  }

  assert.equal(result.statusCode, 200);
  assert.match(result.headers["content-type"], /application\/x-ndjson/);
  assert.equal(result.headers["x-accel-buffering"], "no");

  const lines = result.text.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(lines.length, 2);
  assert.deepEqual(lines.map((l) => l.link).sort(), ["https://medal.tv/clips/aaa", "https://medal.tv/clips/bbb"]);
  assert.ok(lines.every((l) => l.url === REAL));
});

test("/resolve dedupes links so a clip is never paid for twice", async () => {
  const pages = stubClipPages();
  let result;
  try {
    // The same clip as a share url and as an invite url: two strings, one clip page.
    result = await callResolve({ links: ["https://medal.tv/clips/aaa", "https://medal.tv/clips/aaa", "  https://medal.tv/clips/aaa "] });
  } finally {
    pages.restore();
  }

  assert.equal(result.text.trim().split("\n").length, 1);
  assert.equal(pages.asked.length, 1);
});

test("/resolve answers an unreadable clip with an empty url", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response("<html><body>log in to watch</body></html>", { status: 200 });
  try {
    const result = await callResolve({ links: ["https://medal.tv/clips/private"] });
    const [line] = result.text.trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(line, { link: "https://medal.tv/clips/private", url: "" });
  } finally {
    globalThis.fetch = original;
  }
});

test("/resolve stops fetching pages once the client hangs up", async () => {
  const original = globalThis.fetch;
  let asked = 0;
  globalThis.fetch = async () => {
    asked++;
    await new Promise((resolve) => setTimeout(resolve, 20));
    const html = `<script type="application/ld+json">${JSON.stringify({
      "@type": "VideoObject",
      name: "lag",
      contentUrl: REAL,
    })}</script>`;
    return new Response(html, { status: 200, headers: { "content-type": "text/html" } });
  };

  // A real socket this time, because the thing being tested is the socket closing: the route
  // learns the browser went away from `close` on the response.
  const server = http.createServer((request, response) => {
    handleResolve(request, response).catch(() => {});
  });

  try {
    const { port } = await new Promise((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve(server.address()));
    });

    const links = Array.from({ length: 40 }, (_, i) => `https://medal.tv/clips/clip${i}`);
    const body = JSON.stringify({ links });
    const req = http.request(
      { host: "127.0.0.1", port, method: "POST", path: "/resolve",
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } },
      () => {},
    );
    req.on("error", () => {}); // the server may still be writing when we tear the socket down
    req.end(body);

    // Let the first wave of lookups land, then destroy the connection the way a reload does.
    await new Promise((resolve) => setTimeout(resolve, 60));
    req.destroy();

    // Long enough for every remaining page to have been fetched if the walk kept going.
    await new Promise((resolve) => setTimeout(resolve, 300));

    assert.ok(asked < links.length, `client left but ${asked} of ${links.length} clip pages were still fetched`);
  } finally {
    globalThis.fetch = original;
    await new Promise((resolve) => server.close(resolve));
  }
});
