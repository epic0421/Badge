import { test } from "node:test";
import assert from "node:assert/strict";

import { readNdjson } from "../../public/js/lib/ndjson.js";

// `/metadata`, `/sizes` and `/download` all answer with newline-delimited JSON: one object per line,
// flushed as soon as it's ready, so the page paints progress instead of waiting for the whole answer.
// The interesting part is what happens when the stream stops early — a container restarted, a proxy
// cut the connection — because a caller has to tell "that's the last record" from "the rest never
// arrived", and getting it wrong is how a clip gets marked permanently dead for a lookup nobody made.

/**
 * An ndjson `Response` whose body hands out `lines` one chunk at a time and then either closes or
 * breaks. An async generator is what a real connection looks like from here: chunks arrive as they
 * are produced, and a dropped connection surfaces as a throw from the next read.
 */
function ndjsonResponse(lines, { breakStream = false, status = 200 } = {}) {
  let iterator;
  async function* body() {
    for (const line of lines) {
      yield new TextEncoder().encode(line);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    if (breakStream) throw new TypeError("network failure");
  }

  return new Response(
    new ReadableStream({
      async pull(controller) {
        iterator ??= body();
        const next = await iterator.next();
        if (next.done) return controller.close();
        controller.enqueue(next.value);
      },
      async cancel(reason) {
        await iterator?.return?.(reason);
      },
    }),
    { status, headers: { "content-type": "application/x-ndjson" } },
  );
}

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
    (record) => seen.push(record.url),
  );
  assert.deepEqual(seen, ["a", "b"], "the torn line is dropped, the whole lines are not");
  assert.equal(ended, false);
});

test("a record split across chunks is reassembled", async () => {
  const seen = [];
  const ended = await readNdjson(ndjsonResponse(['{"url":', '"a"}\n']), (record) => seen.push(record.url));
  assert.deepEqual(seen, ["a"]);
  assert.equal(ended, true);
});
