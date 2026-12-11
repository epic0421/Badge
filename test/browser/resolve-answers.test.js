import { test } from "node:test";
import assert from "node:assert/strict";

import { resolveClipUrls } from "../../public/js/app/resolve.js";
import { readNdjson } from "../../public/js/lib/ndjson.js";

// `resolveClipUrls` answers for a clip in one of three ways, and the page has to tell them apart:
// a url, `""` (Medal was asked and refused) and `undefined` (nobody ever answered). Collapsing the
// last two means a server restart mid-profile marks the tail of the list permanently dead.

const clip = (id) => ({ link: `https://medal.tv/clips/${id}`, title: `clip ${id}` });

/** Records every answer, in the order it lands. */
const recorder = () => {
  const answers = [];
  return { answers, onUrl: (c, url) => answers.push({ id: c.link.slice(-3), url }) };
};

/**
 * An ndjson `Response` whose body hands out `lines` one chunk at a time and then either closes or
 * breaks. An async generator is what a real connection looks like from here: chunks arrive as they
 * are produced, and a dropped connection surfaces as a throw from the next read.
 */
function ndjsonResponse(lines, { breakStream = false, status = 200 } = {}) {
  async function* body() {
    for (const line of lines) yield new TextEncoder().encode(line);
    if (breakStream) throw new Error("connection reset");
  }
  return new Response(body(), { status, headers: { "content-type": "application/x-ndjson" } });
}

function stubFetch(handler) {
  const previous = globalThis.fetch;
  globalThis.fetch = handler;
  return { restore: () => (globalThis.fetch = previous) };
}

// ---- readNdjson ----

test("readNdjson says whether the stream reached its end", async () => {
  const clean = await readNdjson(ndjsonResponse(['{"url":"a"}\n']), () => {});
  assert.equal(clean, true);

  const broken = await readNdjson(ndjsonResponse(['{"url":"a"}\n'], { breakStream: true }), () => {});
  assert.equal(broken, false, "a stream that dies mid-object is not an ending");
});

test("readNdjson still reports the records it managed to read", async () => {
  const seen = [];
  const ended = await readNdjson(
    ndjsonResponse(['{"url":"a"}\n', '{"url":"b"}\n', '{"url":"c"'], { breakStream: true }),
    (record) => seen.push(record.url)
  );
  assert.deepEqual(seen, ["a", "b"], "the torn line is dropped, the whole lines are not");
  assert.equal(ended, false);
});

// ---- resolveClipUrls ----

test("a url from the server is handed back as-is", async () => {
  const { answers, onUrl } = recorder();
  const fetcher = stubFetch(async () => ndjsonResponse(['{"link":"https://medal.tv/clips/abc","url":"https://cdn.medal.tv/a.mp4"}\n']));
  try {
    await resolveClipUrls([clip("abc")], onUrl);
  } finally {
    fetcher.restore();
  }
  assert.deepEqual(answers, [{ id: "abc", url: "https://cdn.medal.tv/a.mp4" }]);
});

test("an empty url from the server is a refusal and stays one", async () => {
  const { answers, onUrl } = recorder();
  const fetcher = stubFetch(async () => ndjsonResponse(['{"link":"https://medal.tv/clips/abc","url":""}\n']));
  try {
    await resolveClipUrls([clip("abc")], onUrl);
  } finally {
    fetcher.restore();
  }
  assert.deepEqual(answers, [{ id: "abc", url: "" }], "asked and refused is the one answer that's final");
});

test("a stream that breaks leaves the rest of the batch unanswered, not refused", async () => {
  // The regression this exists for: the server died after answering two of three clips. The third
  // was never asked about, and answering it `""` told the page Medal had said no — so the clip was
  // marked unavailable and never asked again, even though it was fine.
  const { answers, onUrl } = recorder();
  const fetcher = stubFetch(async () =>
    ndjsonResponse(
      [
        '{"link":"https://medal.tv/clips/aaa","url":"https://cdn.medal.tv/a.mp4"}\n',
        '{"link":"https://medal.tv/clips/bbb","url":"https://cdn.medal.tv/b.mp4"}\n',
        '{"link":"https://medal.tv/clips/ccc"',
      ],
      { breakStream: true }
    )
  );
  try {
    await resolveClipUrls([clip("aaa"), clip("bbb"), clip("ccc")], onUrl);
  } finally {
    fetcher.restore();
  }

  const byId = Object.fromEntries(answers.map((a) => [a.id, a.url]));
  assert.equal(byId.aaa, "https://cdn.medal.tv/a.mp4");
  assert.equal(byId.bbb, "https://cdn.medal.tv/b.mp4");
  assert.equal(byId.ccc, undefined, "never answered, so not a refusal");
  assert.equal(answers.length, 3, "every clip is still answered exactly once");
});

test("a rejected request answers for its clips without refusing them", async () => {
  // A 400 says the request was wrong, not that the clips are dead.
  const { answers, onUrl } = recorder();
  const fetcher = stubFetch(async () => new Response("nope", { status: 400 }));
  try {
    await resolveClipUrls([clip("abc")], onUrl);
  } finally {
    fetcher.restore();
  }
  assert.deepEqual(answers, [{ id: "abc", url: undefined }]);
});

test("an unreachable server answers for its clips without refusing them", async () => {
  const { answers, onUrl } = recorder();
  const fetcher = stubFetch(async () => {
    throw new TypeError("Failed to fetch");
  });
  try {
    await resolveClipUrls([clip("abc")], onUrl);
  } finally {
    fetcher.restore();
  }
  assert.deepEqual(answers, [{ id: "abc", url: undefined }]);
});

test("a cancelled pass leaves its clips completely unanswered", async () => {
  // Aborting is the page changing its own mind, so it owes the clips nothing — and answering them
  // would mark them "no link yet" for a lookup that was simply stopped.
  const controller = new AbortController();
  const { answers, onUrl } = recorder();
  const fetcher = stubFetch(
    (_url, options) => new Promise((_resolve, reject) => options.signal.addEventListener("abort", () => reject(new Error("aborted"))))
  );
  try {
    const pending = resolveClipUrls([clip("abc")], onUrl, { signal: controller.signal });
    controller.abort();
    await pending;
  } finally {
    fetcher.restore();
  }
  assert.deepEqual(answers, []);
});

test("a clip is answered once even when the server mentions it twice", async () => {
  const { answers, onUrl } = recorder();
  const fetcher = stubFetch(async () =>
    ndjsonResponse(
      ['{"link":"https://medal.tv/clips/abc","url":"https://cdn.medal.tv/a.mp4"}\n{"link":"https://medal.tv/clips/abc","url":""}\n']
    )
  );
  try {
    await resolveClipUrls([clip("abc")], onUrl);
  } finally {
    fetcher.restore();
  }
  assert.deepEqual(answers, [{ id: "abc", url: "https://cdn.medal.tv/a.mp4" }]);
});
