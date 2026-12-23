// @ts-check
// Everything that talks to Medal's video CDN: what we're allowed to ask for, how redirects
// are policed, how many sockets we spend at once, and how one byte range is read.
//
// This is deliberately separate from the routes that use it: their job is answering a browser
// or writing a file, and this file's job is making sure the bytes come from cdn.medal.tv and
// nowhere else. Keeping the allow-list next to the fetch that uses it is what makes it hard to
// bypass — there is no path through here that reaches another host.

import { CDN_CONNECTIONS, USER_AGENT } from "../config.js";
import { MEDAL_CDN_HOST } from "../../shared/medal-links.js";
import { drainBody } from "../utils/response.js";

const MAX_REDIRECTS = 5;
const CONNECT_TIMEOUT_MS = 15_000;
/** A piece that stops delivering bytes for this long is abandoned. */
const CHUNK_IDLE_TIMEOUT_MS = 30_000;

/**
 * Only https://cdn.medal.tv/... on the default port, so this can't be used to fetch arbitrary
 * sites. The explicit port check matters: "https://cdn.medal.tv:4443/" has the right hostname
 * but is a different service, and "http://cdn.medal.tv/" is plain-text and spoofable.
 */
/** @param {unknown} raw */
export function isAllowedVideoUrl(raw) {
  if (typeof raw !== "string") return false;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && url.port === "" && url.hostname === MEDAL_CDN_HOST;
  } catch {
    return false;
  }
}

/** Raised when the CDN sends us somewhere we aren't allowed to follow. */
export class DisallowedRedirectError extends Error {
  /** @param {string} where */
  constructor(where) {
    super(`Medal's CDN redirected off-host to ${where}`);
    this.name = "DisallowedRedirectError";
  }
}

/** Raised when the CDN keeps redirecting and never produces a file. */
class TooManyRedirectsError extends Error {
  constructor() {
    super("Medal's CDN redirected too many times");
    this.name = "TooManyRedirectsError";
  }
}

/**
 * Raised when a ranged response doesn't describe the bytes we asked for.
 *
 * It's a distinct error type rather than a plain `Error` because the download path treats the two
 * differently: a range the CDN answered wrongly means "this file can't be fetched in pieces", and
 * the correct response is to fall back to one plain request. A network failure means the same
 * request is worth making again. Guessing which is which from the message is how a CDN outage ends
 * up silently downgrading every download to a single stream.
 */
export class RangeMismatchError extends Error {
  /** @param {string} why */
  constructor(why) {
    super(`Medal's CDN answered the byte range wrongly: ${why}`);
    this.name = "RangeMismatchError";
  }
}

// "bytes 1024-2047/43637588". RFC 9110 requires a 206 to carry this header, and reserves the
// unsatisfied-range form ("bytes */43637588") for a 416 — so a 206 that sends it, or that sends
// nothing at all, is a CDN that isn't describing the piece it sent.
const CONTENT_RANGE = /^bytes (\d{1,15})-(\d{1,15})\/(\d{1,15})$/;

/**
 * Checks a 206's `content-range` header against the range we asked for, and returns the file's
 * stated size. Throws `RangeMismatchError` if the header is missing, malformed, or describes
 * anything other than the window we requested.
 *
 * Every field is checked, because every one of them is a way a corrupted file gets reported as a
 * saved one. A 206 whose window is shifted by one byte still arrives with the right *number* of
 * bytes, so the byte-count check the writer already does passes, and the file is stitched together
 * out of order — a clip that plays for a second, jumps, and plays again. A total that disagrees
 * with the one the parts were planned from means the last part is missing, or the file changed
 * under us mid-download.
 *
 * `total` is the size the parts were planned from, or null when the caller has no expectation to
 * check against (the probe, which is the one call that exists to *learn* the size).
 */
/**
 * @param {string | null} header
 * @param {{ start: number, end: number, total?: number | null }} expected
 */
export function checkContentRange(header, { start, end, total = null }) {
  const raw = typeof header === "string" ? header.trim() : "";
  const match = CONTENT_RANGE.exec(raw);
  if (!match) {
    throw new RangeMismatchError(raw ? `"${raw}" is not a byte range` : "the response carried no content-range header");
  }

  const gotStart = Number(match[1]);
  const gotEnd = Number(match[2]);
  const gotTotal = Number(match[3]);

  if (gotStart > gotEnd) throw new RangeMismatchError(`"${raw}" is an empty range`);
  if (gotEnd >= gotTotal) throw new RangeMismatchError(`"${raw}" ends past the end of a ${gotTotal}-byte file`);
  if (gotStart !== start) {
    throw new RangeMismatchError(`asked for bytes from ${start}, "${raw}" starts at ${gotStart}`);
  }
  // Checked before the window below, because a total that moved is the more useful thing to say:
  // it means the file changed under us, not just that this one piece is off.
  if (total !== null && gotTotal !== total) {
    throw new RangeMismatchError(`the file was planned as ${total} bytes but "${raw}" says ${gotTotal}`);
  }

  // The last piece of a file is short, so the end we asked for is only expected when the file
  // reaches that far. Anything else is a window we didn't ask for.
  const wantEnd = Math.min(end, gotTotal - 1);
  if (gotEnd !== wantEnd) {
    throw new RangeMismatchError(`asked for bytes up to ${wantEnd}, "${raw}" stops at ${gotEnd}`);
  }

  return gotTotal;
}

/**
 * Counts down a fixed number of permits so we never exceed `limit` CDN requests at once.
 *
 * Medal caps our aggregate speed as well as each connection, so sockets past the cap buy
 * nothing — 16 measured *slower* than a lone stream. The cap also bounds memory: it's the
 * hard ceiling on how many pieces of a clip can be in flight.
 *
 * `acquire` takes the caller's cancel signal. Without it, a piece that was queued behind a full
 * pool kept waiting for a slot it no longer wanted: cancelling a save left every queued piece
 * alive until a socket came free, and each one then paid for a request for bytes nobody would
 * read. A queued waiter that is cancelled leaves the queue instead, and one that has already been
 * handed a slot keeps it, so the holder can give it back normally.
 */
/** A queued caller, and the flag that says its slot has already been handed over. */
/** @typedef {{ handed: boolean, resolve: () => void }} Waiter */

class Semaphore {
  /** @param {number} limit */
  constructor(limit) {
    this.limit = limit;
    this.active = 0;
    /** @type {Waiter[]} */
    this.waiters = [];
  }

  /**
   * @param {AbortSignal | null} [signal]
   * @returns {Promise<void>}
   */
  acquire(signal) {
    if (signal?.aborted) return Promise.reject(new Error("aborted"));
    if (this.active < this.limit) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise((/** @type {(value: void) => void } */ resolve, /** @type {(reason: unknown) => void} */ reject) => {
      /** @type {Waiter} */
      const waiter = {
        handed: false,
        resolve: () => {
          waiter.handed = true;
          signal?.removeEventListener("abort", onAbort);
          resolve();
        },
      };
      const onAbort = () => {
        // Once the slot has been handed over, the holder owns it and will release it; stepping in
        // here would hand out the same socket twice.
        if (waiter.handed) return;
        const at = this.waiters.indexOf(waiter);
        if (at !== -1) this.waiters.splice(at, 1);
        reject(new Error("aborted"));
      };
      this.waiters.push(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  release() {
    // Hand the slot straight to the next waiter so `active` never dips below the limit. A waiter
    // that was cancelled on the way here has already removed itself from the queue, so whoever is
    // at the front still wants the socket.
    const next = this.waiters.shift();
    if (next) next.resolve();
    else this.active -= 1;
  }
}

/**
 * A slot is one socket to the CDN. Held for the whole life of a request, including while its
 * bytes stream back, so the number of slots is also the number of clips that can download at
 * once — which is why the multipart path is what actually uses them.
 */
const cdnSlots = new Semaphore(CDN_CONNECTIONS);

/**
 * Runs `fn` with one CDN socket reserved, always giving the slot back. Rejects without taking a
 * slot if `signal` is or becomes aborted while waiting for one.
 */
/**
 * @template T
 * @param {() => Promise<T>} fn
 * @param {AbortSignal | null} [signal]
 * @returns {Promise<T>}
 */
export async function withCdnSlot(fn, signal) {
  await cdnSlots.acquire(signal);
  try {
    return await fn();
  } finally {
    cdnSlots.release();
  }
}

/**
 * Fetch `url`, following redirects only while they stay on the allowed host.
 *
 * The connect-phase timeout stops a stalled CDN from hanging the request forever (which
 * would tie up one of the browser's few connections to us); it's cleared as soon as headers
 * arrive so a slow-but-healthy video can still stream all the way down.
 *
 * `signal` is the caller's cancel button. It's wired into every hop, so a job that is cancelled
 * while it sits mid-redirect-chain stops there instead of paying for the remaining hops.
 *
 * Redirects are the interesting part. `redirect: "manual"` is used so every hop is checked:
 * a CDN that bounced us to an attacker-chosen host would otherwise be followed silently, and
 * the response we then streamed back would be that host's bytes. A hop off-host is an error,
 * not a "keep going" — returning the 3xx response instead would hand the browser a redirect
 * with no Location to follow, which reads as a corrupt download.
 */
/**
 * @param {string} url
 * @param {string} [range]
 * @param {AbortSignal | null} [signal]
 * @returns {Promise<Response>}
 */
export async function fetchVideo(url, range, signal) {
  let current = url;
  if (!isAllowedVideoUrl(current)) throw new DisallowedRedirectError(current);
  if (signal?.aborted) throw new Error("aborted");

  /** @type {Record<string, string>} */
  const headers = { "user-agent": USER_AGENT, "accept-encoding": "identity" };
  if (range) headers.range = range;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    // `addEventListener` does not replay an `abort` that already fired, so a signal that went off while
    // the previous hop's body was being drained would go unnoticed by the listener below and this hop
    // would be asked for bytes nobody is going to read.
    if (signal?.aborted) throw new Error("aborted");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CONNECT_TIMEOUT_MS);
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    let upstream;
    try {
      upstream = await fetch(current, { redirect: "manual", headers, signal: controller.signal });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }

    const location = upstream.headers.get("location");
    const isRedirect = upstream.status >= 300 && upstream.status < 400 && location;
    if (!isRedirect) return upstream;

    // Every hop we decline to read is a live response holding a socket, so it's released before
    // the next hop is asked — or before the chain is refused.
    await drainBody(upstream);

    // A Location we can't even parse is a CDN misbehaving, not a security event.
    let next;
    try {
      next = new URL(location, current).href;
    } catch {
      throw new DisallowedRedirectError(location);
    }
    if (!isAllowedVideoUrl(next)) throw new DisallowedRedirectError(next);
    current = next;
  }

  throw new TooManyRedirectsError();
}

/**
 * Read one byte range to the end. Returns null if the CDN refused the range (which means
 * "this file has to be streamed in one piece"), and throws if the piece stalls, if `signal`
 * aborts, or if the CDN answered with anything other than exactly the bytes asked for.
 *
 * The per-chunk idle timer is what makes a half-dead CDN survivable: it resets on every chunk,
 * so a slow-but-alive piece is never killed while one that has actually stopped fails quickly
 * instead of hanging the whole clip.
 *
 * `total`, when given, is the file size the pieces were planned from. It's checked against the
 * `content-range` the CDN sends back, because a file that changed length mid-download can't be
 * stitched back together — the piece boundaries no longer line up with the file's.
 */
/**
 * @param {string} target
 * @param {number} start
 * @param {number} end
 * @param {AbortSignal} signal
 * @param {{ total?: number | null }} [options]
 * @returns {Promise<Uint8Array | null>}
 */
export async function fetchRange(target, start, end, signal, { total = null } = {}) {
  return withCdnSlot(async () => {
    let upstream;
    let onAbort;
    try {
      upstream = await fetchVideo(target, `bytes=${start}-${end}`, signal);
      if (upstream.status === 416) {
        // "the range you asked for is outside the file". With a size we planned from, that's a
        // file that shrank under us; without one, it's a CDN refusing a range it should serve.
        // Either way it's not a "won't split" answer, and treating it as one would plan a
        // download from a size the CDN has just told us it doesn't have.
        throw new RangeMismatchError(`the CDN answered 416 for bytes ${start}-${end}`);
      }
      if (upstream.status !== 206) {
        // `null` means one specific thing to the caller: "this file can't be fetched in pieces", which
        // buys a whole-file re-request from byte zero. An error status is not that answer — a 403 says
        // the signed url expired, and a whole-file GET with the same url expires just as hard, so
        // falling back would throw away every piece already landed and pay for a request that cannot
        // succeed. Throwing instead keeps the pieces, skips the pointless fallback, and still reaches
        // `saveClip`'s fresh-url retry, which is the right response to an expired signature.
        if (upstream.status >= 400) {
          await drainBody(upstream);
          throw new Error(`CDN responded ${upstream.status} to a byte range.`);
        }
        return null;
      }

      // A 206 that carries no body is a CDN that said "here is a piece of the file" and sent
      // nothing. `null` would read as "this file won't split" and quietly cost a whole clip.
      if (!upstream.body) throw new RangeMismatchError("the 206 carried no body");

      // Checked before a single byte is read: a piece whose header is wrong is worthless, and a
      // shifted window would otherwise land in the middle of the file.
      checkContentRange(upstream.headers.get("content-range"), { start, end, total });

      // The header states how long the piece is, so the body can be checked against it: a CDN that
      // closes the stream a megabyte early must not hand back a short piece.
      const wanted = end - start + 1;
      const stated = upstream.headers.get("content-length");
      if (stated !== null && /^\d{1,15}$/.test(stated.trim()) && Number(stated) !== wanted) {
        throw new RangeMismatchError(`the piece should be ${wanted} bytes but the CDN stated ${stated}`);
      }

      const reader = upstream.body.getReader();
      const chunks = [];
      let loaded = 0;

      // One abort promise for the whole piece; adding a listener per read would pile
      // thousands of them onto the same signal for a large clip. It still has to come off
      // when this piece finishes: the signal is the batch's cancel button, and a listener
      // kept per part means the job retains one for every part it has ever fetched.
      const aborted = new Promise((_, reject) => {
        onAbort = () => reject(new Error("aborted"));
        signal?.addEventListener("abort", onAbort, { once: true });
      });

      try {
        for (;;) {
          let timer;
          const idle = new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("CDN piece stalled")), CHUNK_IDLE_TIMEOUT_MS);
          });
          let result;
          try {
            result = await Promise.race([reader.read(), idle, aborted]);
          } finally {
            clearTimeout(timer);
          }

          const { done, value } = result;
          if (done) break;
          chunks.push(value);
          loaded += value.length;
          // Checked as it happens rather than at the end: a CDN that sends the *next* piece's
          // bytes as part of this one is a CDN whose windows don't mean anything, and the extra
          // bytes would land in the wrong place in the file.
          if (loaded > wanted) throw new RangeMismatchError(`sent ${loaded} bytes for a ${wanted}-byte piece`);
        }
      } catch (error) {
        // Whatever went wrong, tell the CDN we're done or its socket sits in TIME_WAIT.
        await reader.cancel().catch(() => {});
        throw error;
      }

      if (loaded !== wanted) {
        throw new RangeMismatchError(`sent ${loaded} of the ${wanted} bytes asked for`);
      }

      const bytes = new Uint8Array(loaded);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      return bytes;
    } finally {
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      // Only reached when the body was never read to the end (a refused range, or a throw before
      // getReader()); a body that's already been drained makes this a no-op.
      await drainBody(upstream);
    }
  }, signal);
}
