// @ts-check
// Reading a `application/x-ndjson` response one record at a time.
//
// /metadata, /sizes and /download all stream: one JSON object per line, flushed as soon as it's
// ready, so the page can paint progress instead of waiting for the slowest item. Lines arrive split across
// network chunks, so the trailing fragment has to be held back until its rest turns up.
//
// A torn final line (the stream died mid-object) is dropped rather than thrown: a partial answer
// is normal here — the caller counts what it got against what it asked for.

/**
 * Reads `response` to the end, calling `onRecord(parsedObject)` for each complete line.
 *
 * Resolves when the stream ends, is cancelled or breaks — never rejects, because a stream that
 * stops early is how these endpoints behave when a tab goes away. The resolved answer says which
 * of those it was: `true` only when the body reached its end, so a caller can tell "the server
 * ran out of things to say" from "the server stopped talking".
 *
 * @param {Response} response
 * @param {(record: any) => void} onRecord
 * @returns {Promise<boolean>}
 */
export async function readNdjson(response, onRecord) {
  if (!response.body) return true;

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";

  /** @param {string} line */
  const consume = (line) => {
    if (!line.trim()) return;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      return; // A torn final line; nothing useful to do with it.
    }
    onRecord(record);
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;

      pending += decoder.decode(value, { stream: true });
      const lines = pending.split("\n");
      // `pop` on a `split` result is always defined, but TS doesn't know a split never yields an
      // empty array — and keeping the fragment is the whole point, so default it rather than assert.
      pending = lines.pop() ?? "";
      for (const line of lines) consume(line);
    }
    consume(pending);
    return true;
  } catch {
    // Aborted or disconnected mid-stream; whatever was reported already stands.
    // Only a bail-out needs the cancel — cancelling a stream we read to the end of makes
    // Chrome report the finished request as aborted.
    reader.cancel().catch(() => {});
    return false;
  }
}
