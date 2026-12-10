// Asking the server for clip video links, one at a time as they arrive (POST /resolve).
//
// A profile read returns titles, thumbnails and clip links immediately, but the file behind a
// "disguised" clip costs a whole clip page to obtain, so the server no longer chases them during
// the read. This is the other half of that: the page asks for the links it has and paints them
// in as they land, so a big profile appears instantly instead of after three minutes of dead air.
//
// The same call fixes a collection that's gone stale. Medal signs its CDN urls and the signature
// carries its own deadline — about an hour for the url a content list hands out, about six for
// one obtained from a clip page — so a clip that was downloadable when it was added stops working
// over the course of a long session. A failed download comes back through here for a fresh url.
//
// The conversation is ndjson: one line back per link as it's answered, each carrying the link it
// belongs to. Keyed rather than indexed because the server answers out of order and dedupes, so
// an answer can only be paired back to its clip by the clip id inside the link.

import { clipKey } from "@shared/medal-links.js";
import { readNdjson } from "../lib/ndjson.js";

// Matches the server's cap (src/routes/resolve.js). A profile can hold more clips than that, so
// the slicing below is what keeps a large collection working.
const MAX_LINKS_PER_REQUEST = 2000;

/**
 * Fetches the video url of every clip in `clips`, calling `onUrl(clip, url)` exactly once per
 * clip as the answers land. `url` is "" when Medal won't hand the clip over at all.
 *
 * Resolves when every clip has been answered or `signal` aborts; it never rejects, because a
 * link that can't be found is one missing clip, never a failed job. A stream that dies part way
 * through is answered with "" for everything still waiting, so a caller can rely on the final
 * call rather than counting lines itself.
 */
export async function resolveClipUrls(clips, onUrl, { signal } = {}) {
  const targets = distinctClips(clips);
  if (!targets.length || signal?.aborted) return;

  const byKey = new Map(targets.map((clip) => [clipKey(clip.link), clip]));
  const unanswered = new Set(targets);
  const answer = (clip, url) => {
    if (!unanswered.delete(clip)) return;
    onUrl(clip, url);
  };

  for (const chunk of chunksOf(targets, MAX_LINKS_PER_REQUEST)) {
    if (signal?.aborted) break;

    let response;
    try {
      response = await fetch("/resolve", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ links: chunk.map((clip) => clip.link) }),
        signal,
      });
    } catch {
      break; // Server went away; the clips already answered keep their answers.
    }
    if (!response.ok || !response.body) continue;

    await readNdjson(response, (record) => {
      // A record whose url is absent or the wrong shape is ignored rather than answered with "",
      // so a malformed line is treated as one that never arrived and still gets closed out below.
      const clip = byKey.get(clipKey(record.link));
      if (clip && typeof record.url === "string") answer(clip, record.url);
    });
  }

  // Anything still waiting when we stop for a reason that isn't a cancellation is a clip we're
  // not going to get an answer for. Reporting it lets the caller close the card out instead of
  // leaving a "getting link…" placeholder on screen forever.
  if (!signal?.aborted) for (const clip of unanswered) answer(clip, "");
}

/** `items` in slices of at most `size`, so one oversized request can't be rejected outright. */
function chunksOf(items, size) {
  const out = [];
  for (let start = 0; start < items.length; start += size) out.push(items.slice(start, start + size));
  return out;
}

/** The clips in `clips`, one entry per distinct clip, in the order they were given. */
function distinctClips(clips) {
  const targets = [];
  const seen = new Set();
  for (const clip of clips) {
    const key = clipKey(clip.link);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    targets.push(clip);
  }
  return targets;
}
