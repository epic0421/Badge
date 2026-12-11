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

// Relative, not the "@shared/" import-map specifier: this module is also loaded directly by
// `node --test`, and Node has no import map. See the same note in `lib/filename.js`.
import { clipKey } from "../../../shared/medal-links.js";
import { readNdjson } from "../lib/ndjson.js";

// Matches the server's cap (src/routes/resolve.js). A profile can hold more clips than that, so
// the slicing below is what keeps a large collection working.
const MAX_LINKS_PER_REQUEST = 2000;

/**
 * Fetches the video url of every clip in `clips`, calling `onUrl(clip, url)` exactly once per
 * clip as the answers land.
 *
 * The three things a clip can come back as are deliberately three different values, because they
 * mean three different things and a page must not treat them alike:
 *
 *   a url            — here it is.
 *   `""`             — Medal was asked and refused. Permanent; the card can say "unavailable" and
 *                      stop asking, and asking again would cost another clip page for the same no.
 *   `undefined`      — nobody answered. The server was unreachable, refused the body, or the
 *                      stream died part way through. That says nothing about the clip, so a page
 *                      that marked it unavailable would refuse to retry a clip that was fine all
 *                      along — which is what a server restart in the middle of a thousand-clip
 *                      profile used to do to the tail of the list.
 *
 * Resolves when every clip has been answered or `signal` aborts; it never rejects, because a
 * link that can't be found is one missing clip, never a failed job. Everything still waiting when
 * the pass stops for a reason that isn't a cancellation is closed out with `undefined`, so a caller
 * can rely on the final call rather than counting lines itself.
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
    // A rejected request says nothing about the clips in it, so they stay in `unanswered` and are
    // closed out as "nobody asked" rather than "asked and refused".
    if (!response.ok || !response.body) continue;

    await readNdjson(response, (record) => {
      // A record whose url is absent or the wrong shape is ignored rather than answered, so a
      // malformed line is treated as one that never arrived and still gets closed out below.
      const clip = byKey.get(clipKey(record.link));
      if (clip && typeof record.url === "string") answer(clip, record.url);
    });
  }

  // Anything still waiting when we stop for a reason that isn't a cancellation is a clip nobody
  // ever refused. Reporting it lets the caller close the card out instead of leaving a "getting
  // link…" placeholder on screen forever, but with `undefined`: `""` is reserved for the one case
  // that earned it, a line from the server saying Medal wouldn't hand the clip over.
  if (!signal?.aborted) for (const clip of unanswered) answer(clip, undefined);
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
