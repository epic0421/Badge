// @ts-check
// Medal's guest sessions: how an anonymous visitor gets an API token, and how we keep one
// usable when Medal starts rate limiting.
//
// A profile page draws its clip grid in the browser, so the clips aren't in the HTML — they
// come from Medal's content API, which wants an auth token. Medal hands one out to anonymous
// visitors: POST /api/users makes a throwaway "guest" account and returns a key we replay as
// `x-authentication`.
//
// Medal rate limits in two ways: occasional 503s (handled by retrying with backoff) and a
// per-guest request budget of roughly a dozen calls, after which it answers 429 for about a
// minute. Waiting that out is unacceptable, so a throttled guest is simply replaced — a newly
// created guest is served immediately.
//
// Guests are the scarce resource, so they're created one at a time and any spares sit in a pool
// that every session draws from. Medal's guest tokens never expire, so the pool is kept in a file
// and reloaded after a restart.

import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR, USER_AGENT, FETCH_TIMEOUT_MS } from "../config.js";
import { drainBody } from "../utils/response.js";

export const API = "https://medal.tv/api";

// Medal answers a burst of requests with 503s. Backing off briefly usually gets through.
const TRANSIENT_STATUSES = new Set([500, 502, 503, 504]);
const RETRY_DELAYS_MS = [500, 1500, 3000];

// Sign-up is rate limited too, but recovers in seconds, so that endpoint waits out a 429.
const SIGNUP_RETRY_STATUSES = new Set([...TRANSIENT_STATUSES, 429]);
const SIGNUP_DELAYS_MS = [1000, 2000, 4000, 8000, 15000, 30000];

/**
 * How many times one request will trade in its guest before giving up. Both the 401 and the
 * 429 path are bounded by this: an unbounded 401 loop would spin forever if Medal decided to
 * reject every token we're offered, and each spin is a fresh sign-up against a rate limit.
 */
const MAX_GUEST_ROTATIONS = 20;

/**
 * Resolves after `ms`, or as soon as `signal` aborts — whichever comes first.
 *
 * Retry delays are the longest thing a request does — the clip-page backoff runs to twelve seconds
 * and sign-up waits to thirty — so a caller that gave up must not sit through one and then pay for
 * another request it no longer wants.
 */
/**
 * @param {number} ms
 * @param {AbortSignal | null | undefined} signal
 * @returns {Promise<void>}
 */
function sleep(ms, signal) {
  return new Promise((/** @type {(value: void) => void} */ resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    // `unref` so a pending backoff can't hold the process open past the point anyone cares.
    timer.unref?.();
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

/**
 * The signal one attempt should be made with: the caller's, the per-attempt timeout, or both.
 *
 * Both is the normal case. The timeout is what stops a half-dead Medal endpoint hanging the request
 * forever; the caller's signal is what makes a cancelled job stop paying for requests. Combining
 * them with `AbortSignal.any` keeps both, and `reason` survives, so a caller can still tell its own
 * cancellation from a timeout.
 */
/**
 * @param {AbortSignal | null | undefined} callerSignal
 * @param {number} timeoutMs
 */
function attemptSignal(callerSignal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!callerSignal) return timeout;
  // Already aborted: hand back the caller's signal rather than building a combination for nothing.
  if (callerSignal.aborted) return callerSignal;
  return AbortSignal.any([callerSignal, timeout]);
}

/**
 * Seconds Medal asked us to wait, from a `retry-after` header, or null if it didn't say.
 *
 * Medal sends it on the clip-page rate limit ("retry-after: 10"), and waiting exactly that long
 * is both faster and politer than guessing: the limit is a fixed window, so retrying early just
 * spends another request to be told no again.
 */
/** @param {Response} response */
function retryAfterSeconds(response) {
  const header = response.headers.get("retry-after");
  // Number(null) is 0, which would read as "retry immediately" on every response that didn't
  // send the header at all — so the header has to actually be there.
  if (header === null) return null;
  const seconds = Number(header);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
}

/**
 * fetch() with a fresh timeout per attempt, retrying transient failures with backoff.
 * `retryStatuses` decides which responses count as retryable, `retryDelays` how long to wait
 * between attempts.
 *
 * When a response carries `retry-after` it wins over `retryDelays`, capped by `maxRetryWaitMs`
 * so a server asking for an hour can't stall a request pool.
 *
 * A `signal` in `options` is the caller's cancel button and is honoured throughout: it's wired
 * into every attempt alongside that attempt's own timeout, it's checked before each attempt and
 * before each backoff, and aborting it stops the loop rather than merely interrupting one fetch.
 * Passing only the per-attempt timeout would silently replace the caller's signal, and a cancelled
 * scrape would keep making requests until each one timed out on its own.
 */
/**
 * @param {string} url
 * @param {RequestInit & {
 *   retryStatuses?: Set<number>,
 *   retryDelays?: number[],
 *   maxRetryWaitMs?: number,
 *   honorRetryAfter?: boolean,
 *   timeoutMs?: number,
 *   signal?: AbortSignal | null,
 * }} [options]
 * @returns {Promise<Response>}
 */
export async function fetchWithRetry(url, options = {}) {
  const {
    retryStatuses = TRANSIENT_STATUSES,
    retryDelays = RETRY_DELAYS_MS,
    maxRetryWaitMs = Math.max(...retryDelays),
    honorRetryAfter = false,
    timeoutMs = FETCH_TIMEOUT_MS,
    signal,
    ...init
  } = options;

  for (let attempt = 0; ; attempt++) {
    // Checked before the request rather than relying on the signal to interrupt it: a caller that
    // gave up while we were waiting between attempts shouldn't pay for another request at all.
    if (signal?.aborted) throw abortError(signal);

    try {
      const response = await fetch(url, { ...init, signal: attemptSignal(signal, timeoutMs) });
      if (!retryStatuses.has(response.status) || attempt === retryDelays.length) return response;

      // Honour `retry-after` when it's there; the response is drained so its socket returns to the pool.
      const asked = honorRetryAfter ? retryAfterSeconds(response) : null;
      await drainBody(response);
      if (signal?.aborted) throw abortError(signal);
      if (asked !== null) {
        await sleep(Math.min(asked * 1000, maxRetryWaitMs), signal);
        continue;
      }
    } catch (error) {
      // A cancellation is not a transient failure: retrying it would be a request the caller has
      // explicitly asked us not to make, and it would hide the real reason the job stopped.
      if (signal?.aborted) throw abortError(signal);
      if (attempt === retryDelays.length) throw error;
    }
    await sleep(retryDelays[attempt], signal);
  }
}

/**
 * The caller's own cancellation, with the reason it gave.
 *
 * `AbortSignal.timeout`'s reason is a `TimeoutError`, and a caller that cancelled on purpose gets a
 * `DOMException` named `AbortError`; either way the message is empty, which is useless in a log line
 * and in the queue's failure column.
 */
/** @param {AbortSignal | null | undefined} signal */
function abortError(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const error = new Error("Cancelled.");
  error.name = "AbortError";
  error.cause = reason;
  return error;
}

/** @param {Record<string, string>} [extra] */
export function apiHeaders(extra = {}) {
  return {
    "user-agent": USER_AGENT,
    accept: "application/json",
    // Sent by Medal's own web client; some of their endpoints reject requests without it.
    "medal-user-agent": "Medal-Nextjs/1.0 (simplified_signup)",
    ...extra,
  };
}

// ---- The guest pool ------------------------------------------------------

// The pool lives in DATA_DIR, next to `settings.json`, because that's the one folder the server is
// guaranteed to be able to write and that survives a restart. It used to sit in `os.tmpdir()`, which
// fails both tests: under Docker `/tmp` is a 64 MB tmpfs that is wiped when the container stops, so
// the "survives a restart" cache never actually survived one, and on Linux `/tmp` is 1777 — world
// readable — while the file holds live Medal API keys. DATA_DIR is the user's own folder, bind-mounted
// and already owner-only by the file mode below.
const GUEST_FILE = join(DATA_DIR, "badge-guest.json");
const GUEST_POOL_SIZE = 4; // enough spares to cover a couple of concurrent scrapes

/**
 * How many requests a guest will serve before Medal starts answering 429. Measured against the
 * live API: a guest served exactly twelve content calls and the thirteenth was throttled.
 *
 * The number is only an estimate — it's what one host saw — so it's used to rotate *before*
 * guessing wrong, never to trust a guest past it. A guest that 429s anyway is still replaced.
 */
const GUEST_REQUEST_BUDGET = 12;

// The file holds live API keys, so it's created owner-only. `mode` only applies when the file is
// created, so an existing file from an older version keeps whatever mode it already had — hence the
// explicit chmod below on every write.
const OWNER_ONLY = { mode: 0o600 };

/** One spare guest: its token, and how many requests it has already answered. */
/** @typedef {{ token: string, used: number }} Guest */

/** @type {Guest[]} */
const guestPool = readCachedGuests();
/** The sign-up every caller is waiting on, or null when nobody is signing up. */
/** @type {Promise<void> | null} */
let makingGuest = null;

function readCachedGuests() {
  try {
    const saved = JSON.parse(readFileSync(GUEST_FILE, "utf8"));
    // Older versions saved a single guest, and didn't track spend at all; accept either shape.
    const savedList = Array.isArray(saved) ? saved : [saved];
    return savedList
      .filter((guest) => guest?.userId && guest?.key)
      .map((guest) => ({ token: `${guest.userId},${guest.key}`, used: guest.used ?? 0 }))
      .slice(0, GUEST_POOL_SIZE);
  } catch {
    // No usable cache yet — we'll sign up below.
  }
  return [];
}

/** @param {Guest[]} guests */
function writeCachedGuests(guests) {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    const saved = guests.map(({ token, used }) => {
      const [userId, key] = token.split(",");
      return { userId, key, used };
    });
    writeFileSync(GUEST_FILE, JSON.stringify(saved), OWNER_ONLY);
    // `mode` above is only honoured when the file is created, and a cache written by an older
    // version — or by a process with a different umask — is already there. Cheap to insist on.
    chmodSync(GUEST_FILE, 0o600);
  } catch {
    // A missing cache only costs a fresh sign-up next restart.
  }
}

/** Create a throwaway guest account and return its "userId,key" auth token. */
/** @param {AbortSignal | null | undefined} [signal] */
async function createGuest(signal) {
  const response = await fetchWithRetry(`${API}/users`, {
    method: "POST",
    headers: apiHeaders({ "content-type": "application/json" }),
    body: JSON.stringify({ userName: "guest", email: "guest", password: randomUUID() }),
    retryStatuses: SIGNUP_RETRY_STATUSES,
    retryDelays: SIGNUP_DELAYS_MS,
    signal,
  });
  if (!response.ok) {
    // Rejected without being read, this response holds its socket until the body times out. A walk
    // rotates through up to MAX_GUEST_ROTATIONS guests and every rotation signs one up, so a sign-up
    // endpoint that answers 4xx would park that many sockets — see the note on apiGet.
    await drainBody(response);
    throw new Error(`guest sign-up was rejected (HTTP ${response.status})`);
  }

  const auth = (await response.json())?.auth;
  if (!auth?.userId || !auth?.key) throw new Error("guest sign-up returned no auth key");

  return `${auth.userId},${auth.key}`;
}

/** Saves the spare guests so a restart doesn't have to sign up again. */
function persistPool() {
  writeCachedGuests(guestPool);
}

/**
 * The least-spent spare guest, or a freshly signed-up one when the pool has run dry.
 *
 * Guests are drawn cheapest-first so a half-spent guest is finished off before a fresh one is
 * opened: that keeps the number of live guests down, and sign-ups are the part of this file that
 * actually rate limits. Sign-ups are serialised through one shared promise so a burst of parallel
 * requests can't stampede the sign-up endpoint; whoever loses the race loops back and picks up the
 * guest the winner just added.
 *
 * `signal` is the caller's cancel button, honoured *while waiting* — a sign-up that has to wait out
 * Medal's rate limit sleeps for up to thirty seconds, and a cancelled walk should leave the queue.
 */
/**
 * @param {AbortSignal | null | undefined} [signal]
 * @returns {Promise<Guest>}
 */
async function takeGuest(signal) {
  for (;;) {
    let best = -1;
    for (let i = 0; i < guestPool.length; i++) {
      if (best === -1 || guestPool[i].used < guestPool[best].used) best = i;
    }
    if (best !== -1) {
      const [guest] = guestPool.splice(best, 1);
      return guest;
    }
    if (signal?.aborted) throw abortError(signal);

    if (!makingGuest) {
      // The shared promise is deliberately *not* wired to any one caller's signal: whoever is
      // second in line still wants the guest the first is paying for, and a cancellation that
      // rejected the shared promise would fail them for someone else's decision.
      makingGuest = (async () => {
        try {
          guestPool.push({ token: await createGuest(), used: 0 });
        } finally {
          makingGuest = null;
        }
      })();
    }
    await raceAbort(makingGuest, signal);
  }
}

/**
 * Awaits `promise`, but rejects as soon as `signal` aborts.
 *
 * The waiting is what needs cancelling, not the work: `makingGuest` is other callers' business too,
 * so it keeps running for them while this one walks away.
 */
/**
 * @template T
 * @param {Promise<T>} promise
 * @param {AbortSignal | null | undefined} signal
 * @returns {Promise<T>}
 */
function raceAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

// ---- Sessions ------------------------------------------------------------

/**
 * A walk's handle on one guest. Walks that run in parallel each hold their own session, so
 * one walk burning its budget can't rotate a guest out from under another walk mid-request.
 *
 * `used` is how many requests the guest in hand has answered, carried across rotations so a
 * session that inherits a half-spent guest doesn't treat it as fresh.
 */
/**
 * A walk's handle on one guest.
 *
 * @typedef {{ token: string, used: number, signingUp: Promise<string> | null }} GuestSession
 */
export function createSession() {
  return { token: "", used: 0, signingUp: null };
}

/**
 * The token to retry with, drawing a guest once even if several requests on this session hit the
 * throttle at the same moment.
 *
 * The in-flight draw is shared by the session rather than by the caller, so a cancellation that
 * arrives while it's running has to be re-thrown to *this* caller without poisoning the shared
 * promise — otherwise a second request on the same session would be handed the first one's
 * cancellation as its answer.
 */
/**
 * @param {GuestSession} session
 * @param {AbortSignal | null | undefined} signal
 * @returns {Promise<string>}
 */
function newGuest(session, signal) {
  if (!session.signingUp) {
    session.signingUp = takeGuest().then(
      (guest) => {
        session.token = guest.token;
        session.used = guest.used;
        session.signingUp = null;
        return guest.token;
      },
      (error) => {
        session.signingUp = null;
        throw error;
      }
    );
  }
  return raceAbort(session.signingUp, signal);
}

/**
 * Hands a session's guest back to the pool once its walk is done. A walk usually stops with several
 * of its dozen requests left unused, and recycling those is what keeps back-to-back scrapes off the
 * sign-up endpoint, which is the part that actually throttles.
 *
 * A guest that has spent its whole budget goes the other way. It looks like a spare and is
 * accepted by nothing; handing it back only moves the wall of 429s to whoever draws it next,
 * which is the single most expensive thing this pool can do.
 */
/** @param {GuestSession} session */
export function releaseSession(session) {
  const spendable = session.used < GUEST_REQUEST_BUDGET;
  const duplicate = guestPool.some((guest) => guest.token === session.token);
  if (session.token && spendable && !duplicate && guestPool.length < GUEST_POOL_SIZE) {
    guestPool.push({ token: session.token, used: session.used });
    persistPool();
  }
  session.token = "";
  session.used = 0;
}

/**
 * GET a Medal API path with this session's guest token.
 *
 * A guest is swapped out *before* it's asked for more than it can answer: once it has served
 * GUEST_REQUEST_BUDGET calls the next one is a guaranteed 429, and a walk that speculates four
 * pages ahead will collect four of them. Rotating on the count instead costs nothing, because a
 * fresh guest is served immediately. A 401 (rejected token) or a 429 that arrives anyway — the
 * budget is an estimate, so it sometimes is — still means throw the guest away and try again.
 *
 * Every response we don't return is drained first. A response whose body is never read holds
 * its socket open until it times out, and a walk that rotates through twenty guests would
 * otherwise leave twenty sockets parked.
 *
 * `signal` is the caller's cancel button. It's checked before each attempt and passed down to the
 * fetch and to any guest sign-up the rotation needs, so a cancelled walk stops within one request
 * rather than after up to twenty of them.
 */
/**
 * @param {string} path
 * @param {GuestSession} [session]
 * @param {{ signal?: AbortSignal | null }} [options]
 * @returns {Promise<Response>}
 */
export async function apiGet(path, session = createSession(), { signal } = {}) {
  for (let rotation = 0; ; rotation++) {
    if (signal?.aborted) throw abortError(signal);
    if (!session.token || session.used >= GUEST_REQUEST_BUDGET) await newGuest(session, signal);

    session.used++;
    const response = await fetchWithRetry(`${API}/${path}`, {
      headers: apiHeaders({ "x-authentication": session.token }),
      signal,
    });

    const throttled = response.status === 401 || response.status === 429;
    if (!throttled || rotation === MAX_GUEST_ROTATIONS) return response;

    await drainBody(response);
    session.used = GUEST_REQUEST_BUDGET; // this guest answered its last thing
  }
}
