import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// The file-writing half of a save, on its own: no job, no snapshot, no page.
//
// What's worth pinning here is the two rules the split rests on — a clip is never written to its
// final name, and a failure leaves nothing behind — because both are now enforced in one place
// (`saveClip`) rather than by the job's `catch` block agreeing with the writer.

const clipUrl = "https://cdn.medal.tv/mediac/aaa.mp4?auth=exp=9999999999~hmac=abc";
const clip = (over = {}) => ({ url: clipUrl, title: "clip", date: "2024-05-01T12:00:00.000Z", size: 0, link: "", ...over });

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "badge-save-"));
}

/** Replaces `fetch` for the duration of `body`, counting the calls. */
function stubFetch(makeResponse) {
  const original = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url, init) => {
    asked.push(String(url));
    return makeResponse(url, init);
  };
  return { asked, restore: () => (globalThis.fetch = original) };
}

const { saveClip, uniqueFileName, profileDirs } = await import("../../src/jobs/download-file.js");
const { isDiskFailure } = await import("../../src/cdn/stream.js");
const { clearUrlCache } = await import("../../src/medal/url-cache.js");

/**
 * A `fetch` that answers like Medal: the clip page hands back JSON-LD naming a signed file, and
 * the CDN serves it. Anything else is a 404, so a request the code has no business making shows up
 * as a missing url rather than silently succeeding.
 */
function medalStub() {
  const original = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url) => {
    const target = String(url);
    asked.push(target);
    if (target.includes("/clips/")) {
      const body = `<script type="application/ld+json">${JSON.stringify({
        "@type": "VideoObject",
        contentUrl: clipUrl,
      })}</script>`;
      return new Response(body, { status: 200 });
    }
    return new Response(new Uint8Array([9, 9]), { status: 200, headers: { "content-length": "2" } });
  };
  return { asked, restore: () => (globalThis.fetch = original) };
}

test("a saved clip lands at its final name and carries the clip's own date", async () => {
  const dir = tempDir();
  const bytes = new Uint8Array([1, 2, 3, 4]);
  const stub = stubFetch(() => new Response(bytes, { status: 200, headers: { "content-length": String(bytes.length) } }));
  try {
    const written = await saveClip(clip(), { fileName: "one.mp4", dir, index: 0, signal: null });

    assert.equal(written, bytes.length);
    assert.deepEqual([...fs.readFileSync(path.join(dir, "one.mp4"))], [...bytes]);
    // No `.part` survives a successful save.
    assert.deepEqual(fs.readdirSync(dir), ["one.mp4"]);
    // The modified time is the clip's recorded date, not the download's.
    const mtime = fs.statSync(path.join(dir, "one.mp4")).mtime;
    assert.equal(new Date(mtime).toISOString(), new Date("2024-05-01T12:00:00.000Z").toISOString());
  } finally {
    stub.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed save leaves no partial file behind", async () => {
  const dir = tempDir();
  // A body that dies part way through: the file stream is destroyed mid-write, which is exactly the
  // case a truncated `.part` would otherwise be mistaken for a saved clip.
  const stub = stubFetch(
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array([1, 2, 3]));
            controller.error(new Error("connection reset"));
          },
        }),
        { status: 200 }
      )
  );
  try {
    await assert.rejects(() => saveClip(clip(), { fileName: "one.mp4", dir, index: 0, signal: null }));
    assert.deepEqual(fs.readdirSync(dir), [], "the temp file is removed and nothing was renamed into place");
  } finally {
    stub.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a clip with no url is looked up before it is fetched", async () => {
  clearUrlCache();
  const dir = tempDir();
  const stub = medalStub();
  try {
    // A disguised clip arrives with an empty url; the lookup happens here, so one unresolved clip
    // costs that clip rather than the batch.
    const written = await saveClip(clip({ url: "", link: "https://medal.tv/clips/needslookup" }), {
      fileName: "one.mp4",
      dir,
      index: 0,
      signal: null,
    });
    assert.equal(written, 2);
    assert.ok(stub.asked.some((url) => url.includes("/clips/needslookup")), "the clip page was asked for the real url");
    assert.deepEqual(fs.readdirSync(dir), ["one.mp4"]);
  } finally {
    stub.restore();
    clearUrlCache();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a clip with no url and nothing to look up fails with a message the page can show", async () => {
  clearUrlCache();
  const dir = tempDir();
  const stub = medalStub();
  try {
    await assert.rejects(
      () => saveClip(clip({ url: "", link: "" }), { fileName: "one.mp4", dir, index: 0, signal: null }),
      /Couldn't find a video link/
    );
    assert.equal(stub.asked.length, 0, "nothing is fetched when there's no clip id to ask about");
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally {
    stub.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a file that can't be moved into place is not retried as a dead url", async () => {
  clearUrlCache();
  const dir = tempDir();
  const bytes = new Uint8Array([1, 2, 3, 4]);
  // A different signed url each time the clip page is asked, so `recoverUrl` accepts the answer
  // and a retry would genuinely go back to the CDN.
  const other = "https://cdn.medal.tv/mediac/bbb.mp4?auth=exp=9999999999~hmac=abc";
  const asked = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const target = String(url);
    asked.push(target);
    if (target.includes("/clips/")) {
      const body = `<script type="application/ld+json">${JSON.stringify({ "@type": "VideoObject", contentUrl: other })}</script>`;
      return new Response(body, { status: 200 });
    }
    return new Response(bytes, { status: 200, headers: { "content-length": String(bytes.length) } });
  };
  try {
    // A name the filesystem refuses — an existing directory in the way here, a name too long in
    // practice. The download succeeded; only the move failed, and a fresh CDN url cannot help.
    fs.mkdirSync(path.join(dir, "one.mp4"));

    // `size: 4` matches the body, so the downloader takes its single-request path.
    await assert.rejects(() =>
      saveClip(clip({ size: 4, link: "https://medal.tv/clips/retryable" }), { fileName: "one.mp4", dir, index: 0, signal: null })
    );
    // One CDN request, not two: the retry exists for a stale signed url, and paying for a whole
    // second download to fail the same move again is the expensive way to report a filesystem
    // problem — and it's the wrong line in the log besides.
    assert.deepEqual(asked.filter((url) => url.includes("cdn.medal.tv")), [clipUrl]);
    assert.deepEqual(fs.readdirSync(dir), ["one.mp4"], "the temp file is removed");
  } finally {
    globalThis.fetch = original;
    clearUrlCache();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ENOTDIR and EEXIST are classified as disk failures", () => {
  assert.equal(isDiskFailure({ code: "ENOTDIR" }), true);
  assert.equal(isDiskFailure({ code: "EEXIST" }), true);
});

test("a disk write failure does not trigger URL recovery or a second download", async () => {
  clearUrlCache();
  const root = tempDir();
  const dir = path.join(root, "missing");
  const asked = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200, headers: { "content-length": "4" } });
  };
  try {
    await assert.rejects(() =>
      saveClip(clip({ size: 4, link: "https://medal.tv/clips/disk-error" }), {
        fileName: "one.mp4",
        dir,
        index: 0,
        signal: null,
      }),
    );
    assert.deepEqual(asked, [clipUrl], "a filesystem error cannot be fixed by another signed URL");
    assert.deepEqual(fs.readdirSync(root), [], "the failed temporary write is cleaned up");
  } finally {
    globalThis.fetch = original;
    clearUrlCache();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a zero content-length cannot hide a non-empty response body", async () => {
  const dir = tempDir();
  const stub = stubFetch(() => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-length": "0" } }));
  try {
    await assert.rejects(() => saveClip(clip({ size: 4 }), { fileName: "one.mp4", dir, index: 0, signal: null }));
    assert.deepEqual(fs.readdirSync(dir), [], "the inconsistent response is not renamed into place");
  } finally {
    stub.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a same-host redirect cannot save a stand-in or share render", async () => {
  const targets = [
    "https://cdn.medal.tv/assets/video/privacy-protected-guest.mp4",
    "https://cdn.medal.tv/ugcc/content-social/share.mp4",
  ];
  for (const target of targets) {
    const dir = tempDir();
    const original = globalThis.fetch;
    const asked = [];
    globalThis.fetch = async (url) => {
      asked.push(String(url));
      if (asked.length === 1) return new Response(null, { status: 302, headers: { location: target } });
      return new Response("not found", { status: 404 });
    };
    try {
      await assert.rejects(() => saveClip(clip({
        url: "https://cdn.medal.tv/mediac/abc.mp4?auth=exp=9999999999~hmac=abc",
        link: "https://medal.tv/clips/abc",
        size: 3,
      }), { fileName: "one.mp4", dir, index: 0, signal: null }));
      assert.deepEqual(fs.readdirSync(dir), [], "a refused redirect leaves no saved file");
      assert.ok(!asked.includes(target), "the stand-in/share target must never be fetched");
    } finally {
      globalThis.fetch = original;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("a redirect retry compares against the final URL, not the original URL", async () => {
  clearUrlCache();
  const dir = tempDir();
  const originalUrl = "https://cdn.medal.tv/mediac/original.mp4?auth=exp=1~hmac=abc";
  const finalUrl = "https://cdn.medal.tv/mediac/final.mp4?auth=exp=1~hmac=abc";
  const asked = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const target = String(url);
    asked.push(target);
    if (target.includes("/socialVideoUrl")) return new Response(null, { status: 307, headers: { location: finalUrl } });
    if (target === originalUrl) return new Response(null, { status: 302, headers: { location: finalUrl } });
    if (target === finalUrl) return new Response("expired", { status: 403 });
    return new Response("not found", { status: 404 });
  };
  try {
    await assert.rejects(() =>
      saveClip(clip({ url: originalUrl, link: "https://medal.tv/clips/redirected", size: 4 }), {
        fileName: "one.mp4",
        dir,
        index: 0,
        signal: null,
      }),
    );
    assert.equal(asked.filter((url) => url === finalUrl).length, 1, "the final URL is not downloaded twice");
    assert.deepEqual(fs.readdirSync(dir), [], "the failed attempt leaves no partial file");
  } finally {
    globalThis.fetch = original;
    clearUrlCache();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a stale signed url is retried once with a fresh one, and the clip is saved", async () => {
  clearUrlCache();
  const dir = tempDir();
  const bytes = new Uint8Array([1, 2, 3, 4]);
  // The clip page hands back a *different* signed url each time it's asked — which is exactly the
  // situation a retry is for: the url the page was holding has gone stale (its signature window
  // closed, or the CDN rotated it), and only a fresh ask produces one the CDN will serve.
  const fresh = "https://cdn.medal.tv/mediac/fresh.mp4?auth=exp=9999999999~hmac=xyz";
  const asked = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const target = String(url);
    asked.push(target);
    if (target.includes("/clips/")) {
      const body = `<script type="application/ld+json">${JSON.stringify({ "@type": "VideoObject", contentUrl: fresh })}</script>`;
      return new Response(body, { status: 200 });
    }
    // The url the clip arrived with is refused (403 — the usual sign of an expired signature); the
    // freshly recovered one is served.
    if (target === clipUrl) return new Response("forbidden", { status: 403 });
    return new Response(bytes, { status: 200, headers: { "content-length": String(bytes.length) } });
  };
  try {
    const written = await saveClip(clip({ size: 4, link: "https://medal.tv/clips/stale" }), { fileName: "one.mp4", dir, index: 0, signal: null });
    assert.equal(written, 4, "the retry saved the whole clip");
    assert.deepEqual(fs.readdirSync(dir), ["one.mp4"]);

    const cdn = asked.filter((url) => url.includes("cdn.medal.tv"));
    assert.deepEqual(cdn, [clipUrl, fresh], "the stale url was tried, then the fresh one — not the stale url twice");
    // The fresh url came from a real ask, not the cache: the cache still holds the url that just 403'd.
    assert.ok(asked.some((url) => url.includes("/clips/stale")), "the clip page was asked for a new signed url");
  } finally {
    globalThis.fetch = original;
    clearUrlCache();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a recovered url is not retried unchanged", async () => {
  clearUrlCache();
  const dir = tempDir();
  const recovered = "https://cdn.medal.tv/mediac/retryable.mp4?auth=exp=9999999999~hmac=abc";
  let cdnCalls = 0;
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const href = String(url);
    if (href.includes("/socialVideoUrl")) return new Response(null, { status: 307, headers: { location: recovered } });
    if (href.includes("/clips/retryable")) {
      return new Response(`<script type="application/ld+json">${JSON.stringify({ contentUrl: recovered })}</script>`, { status: 200 });
    }
    if (href === recovered) {
      cdnCalls += 1;
      return new Response("expired", { status: 403 });
    }
    return new Response("not found", { status: 404 });
  };
  try {
    await assert.rejects(() => saveClip(clip({ url: "", link: "https://medal.tv/clips/retryable", size: 4 }), {
      fileName: "one.mp4",
      dir,
      index: 0,
      signal: null,
    }));
    assert.equal(cdnCalls, 1, "the retry must not fetch the same recovered url again");
    assert.deepEqual(fs.readdirSync(dir), [], "the failed attempt leaves no partial file");
  } finally {
    globalThis.fetch = original;
    clearUrlCache();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a share re-encode is recovered instead of downloaded", async () => {
  clearUrlCache();
  const dir = tempDir();
  const share = "https://cdn.medal.tv/ugcc/content-social/share.mp4?auth=exp=9999999999~hmac=abc";
  const stub = medalStub();
  try {
    const written = await saveClip(clip({ url: share, link: "https://medal.tv/clips/share-render", size: 2 }), {
      fileName: "one.mp4",
      dir,
      index: 0,
      signal: null,
    });
    assert.equal(written, 2);
    assert.deepEqual(stub.asked.filter((url) => url.includes("cdn.medal.tv")), [clipUrl]);
    assert.deepEqual(fs.readdirSync(dir), ["one.mp4"]);
  } finally {
    stub.restore();
    clearUrlCache();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("two clips sharing a title get different names", () => {
  const used = new Set();
  const first = uniqueFileName("Best clip", used);
  const second = uniqueFileName("Best clip", used);

  assert.equal(first, "Best clip.mp4");
  assert.equal(second, "Best clip_1.mp4");
});

test("a clip field can't escape the output folder", () => {
  const used = new Set();
  const name = uniqueFileName("../../../../etc/passwd", used);

  // Only the final path component survives, so the worst a hostile title can do is name itself.
  assert.equal(name, "passwd.mp4");
  assert.ok(!name.includes("/"));
});

// ---- profileDirs ----

test("a batch that isn't multi-profile is not split into subfolders", () => {
  // One uploader is the common case, and a folder holding one profile's files is just a folder nobody
  // asked to open; a batch where nothing carries an uploader isn't attributable to anyone either. Both
  // keep the dated folder itself as the layout.
  assert.equal(profileDirs([{ username: "alice" }, { username: "alice" }]).size, 0, "one uploader");
  assert.equal(profileDirs([{ username: "" }, { title: "no uploader field" }]).size, 0, "no uploader at all");
});

test("a multi-profile batch gives each uploader their own subfolder", () => {
  const dirs = profileDirs([{ username: "alice" }, { username: "bob" }, { username: "alice" }]);
  assert.deepEqual(dirs.get(0), "alice");
  assert.deepEqual(dirs.get(1), "bob");
  assert.deepEqual(dirs.get(2), "alice", "the same uploader shares one folder");
});

test("a clip with no uploader in a split batch stays in the dated folder", () => {
  // It can't be attributed to any profile, so it isn't filed under a guess.
  const dirs = profileDirs([{ username: "alice" }, { username: "bob" }, { username: "" }]);
  assert.deepEqual(dirs.get(0), "alice");
  assert.deepEqual(dirs.get(1), "bob");
  assert.equal(dirs.has(2), false, "the uploader-less clip gets no subfolder");
});

test("two uploaders whose names clean to the same folder don't collide", () => {
  // `clean` drops punctuation, so "jo.hn" and "john" would otherwise file over each other.
  const dirs = profileDirs([{ username: "jo.hn" }, { username: "john" }, { username: "jane" }]);
  const names = [dirs.get(0), dirs.get(1)];
  assert.notEqual(names[0], names[1], "the two uploaders get different folders");
  assert.ok(names.includes("john"), "one keeps the clean name");
  assert.ok(names.some((n) => /^john_\d$/.test(n)), "the other gets a numeric suffix");
});

test("a hostile uploader name can't escape the dated folder", () => {
  const dirs = profileDirs([{ username: "../../../../etc/pwned" }, { username: "bob" }]);
  const name = dirs.get(0);
  assert.ok(!name.includes("/"), "no path separators survive");
  assert.ok(!name.includes(".."), "no traversal");
});

test("a long non-Latin uploader name gives a folder name the filesystem will accept", () => {
  // A folder is a path component like a filename is, so it's bounded in *bytes*, not characters: a
  // 100-character CJK username is 300 bytes of UTF-8, and `mkdir` refuses that with ENAMETOOLONG —
  // which would fail every clip that uploader posted. The limit is 255 bytes, with room left for the
  // `_n` suffix a collision needs.
  const long = "あ".repeat(100); // 300 bytes
  const dirs = profileDirs([{ username: long }, { username: "bob" }]);
  const name = dirs.get(0);
  assert.ok(Buffer.byteLength(name, "utf8") <= 255, `folder is ${Buffer.byteLength(name, "utf8")} bytes`);
  assert.ok(name.length > 0, "the name isn't truncated away to nothing");
});

test("two long uploader names that truncate to the same folder still get distinct names", () => {
  // The byte budget is applied *before* the dedup suffix, so the suffix can't be the thing that tips a
  // just-fits name back over 255 bytes.
  const a = "あ".repeat(100);
  const b = "あ".repeat(120); // cleans and truncates to the same prefix as `a`
  const dirs = profileDirs([{ username: a }, { username: b }]);
  const names = [dirs.get(0), dirs.get(1)];
  assert.notEqual(names[0], names[1], "the two uploaders still get different folders");
  for (const name of names) {
    assert.ok(Buffer.byteLength(name, "utf8") <= 255, `folder is ${Buffer.byteLength(name, "utf8")} bytes`);
  }
});

test("a single response that arrives after cancellation is not saved", async () => {
  const dir = tempDir();
  const controller = new AbortController();
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    controller.abort();
    return new Response(new Uint8Array([1, 2, 3, 4]), {
      status: 200,
      headers: { "content-length": "4" },
    });
  };
  try {
    await assert.rejects(() => saveClip(clip({ size: 4 }), {
      fileName: "one.mp4",
      dir,
      index: 0,
      signal: controller.signal,
    }), /aborted/);
    assert.deepEqual(fs.readdirSync(dir), [], "cancellation leaves no partial file");
  } finally {
    globalThis.fetch = original;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("cancellation before the final rename leaves no file behind", async () => {
  const dir = tempDir();
  const controller = new AbortController();
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(new Uint8Array([1, 2, 3, 4]), {
    status: 200,
    headers: { "content-length": "4" },
  });
  try {
    await assert.rejects(() => saveClip(clip({ size: 4 }), {
      fileName: "one.mp4",
      dir,
      index: 0,
      signal: controller.signal,
      onProgress: () => controller.abort(),
    }), /aborted/);
    assert.deepEqual(fs.readdirSync(dir), [], "cancellation before rename cleans up the temporary file");
  } finally {
    globalThis.fetch = original;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("cancelling a download aborts its URL recovery lookup", async () => {
  clearUrlCache();
  const dir = tempDir();
  const controller = new AbortController();
  const original = globalThis.fetch;
  let lookupSignal;
  let lookupCompleted = false;
  globalThis.fetch = async (url, options = {}) => {
    if (String(url).includes("/clips/recover-cancel")) {
      lookupSignal = options?.signal;
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 80);
        options?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new Error("aborted"));
        }, { once: true });
      });
      lookupCompleted = true;
      return new Response(`<script type="application/ld+json">${JSON.stringify({ contentUrl: clipUrl })}</script>`, { status: 200 });
    }
    return new Response("not stubbed", { status: 404 });
  };
  const abortTimer = setTimeout(() => controller.abort(), 10);
  try {
    await assert.rejects(() => saveClip(clip({ url: "", link: "https://medal.tv/clips/recover-cancel" }), {
      fileName: "one.mp4",
      dir,
      index: 0,
      signal: controller.signal,
    }));
    assert.equal(lookupCompleted, false, "the recovery request must not finish after cancellation");
    assert.equal(lookupSignal?.aborted, true, "the recovery request must receive the caller's signal");
    assert.deepEqual(fs.readdirSync(dir), [], "cancellation leaves no partial file");
  } finally {
    clearTimeout(abortTimer);
    globalThis.fetch = original;
    clearUrlCache();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
