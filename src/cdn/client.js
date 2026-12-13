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
class Semaphore {
  constructor(limit) {
    this.limit = limit;
    this.active = 0;
    this.waiters = [];
  }

  acquire(signal) {
    if (signal?.aborted) return Promise.reject(new Error("aborted"));
    if (this.active < this.limit) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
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
export async function fetchVideo(url, range, signal) {
  let current = url;
  if (!isAllowedVideoUrl(current)) throw new DisallowedRedirectError(current);
  if (signal?.aborted) throw new Error("aborted");

  const headers = { "user-agent": USER_AGENT, "accept-encoding": "identity" };
  if (range) headers.range = range;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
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
 * "this file has to be streamed in one piece"), and throws if the piece stalls or `signal`
 * aborts.
 *
 * The per-chunk idle timer is what makes a half-dead CDN survivable: it resets on every chunk,
 * so a slow-but-alive piece is never killed while one that has actually stopped fails quickly
 * instead of hanging the whole clip.
 */
export async function fetchRange(target, start, end, signal) {
  return withCdnSlot(async () => {
    let upstream;
    let onAbort;
    try {
      upstream = await fetchVideo(target, `bytes=${start}-${end}`, signal);
      if (upstream.status !== 206) return null;
      if (!upstream.body) return new Uint8Array(0);

      const reader = upstream.body.getReader();
      const chunks = [];
      let loaded = 0;

      // One abort promise for the whole piece; adding a listener per read would pile
      // thousands of them onto the same signal for a large clip. It still has to come off
      // when this piece finishes: the signal is the batch's cancel button, and a listener
      // kept per part means the job retains one for every part it has ever fetched.
      const aborted = new Promise((_, reject) => {
        onAbort = () => reject(new Error("aborted"));
        signal.addEventListener("abort", onAbort, { once: true });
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
        }
      } catch (error) {
        // Whatever went wrong, tell the CDN we're done or its socket sits in TIME_WAIT.
        await reader.cancel().catch(() => {});
        throw error;
      }

      const bytes = new Uint8Array(loaded);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      return bytes;
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
      // Only reached when the body was never read to the end (a refused range, or a throw before
      // getReader()); a body that's already been drained makes this a no-op.
      await drainBody(upstream);
    }
  }, signal);
}
