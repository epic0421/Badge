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
// Guests are the scarce resource (sign-up is rate limited too, but recovers in seconds, so
// that endpoint does wait), so they're created one at a time and any spares sit in a pool that
// every session draws from. Medal's guest tokens never expire, so the pool is kept in a file
// and reloaded after a restart.

import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { USER_AGENT, FETCH_TIMEOUT_MS } from "../config.js";
import { drainBody } from "../utils/response.js";

export const API = "https://medal.tv/api";

// Medal answers a burst of requests with 503s. Backing off briefly usually gets through.
const TRANSIENT_STATUSES = new Set([500, 502, 503, 504]);
const RETRY_DELAYS_MS = [500, 1500, 3000];

// Sign-up is rate limited too, but recovers in seconds, so that endpoint does wait out a 429
// instead of trading in its guest.
const SIGNUP_RETRY_STATUSES = new Set([...TRANSIENT_STATUSES, 429]);
const SIGNUP_DELAYS_MS = [1000, 2000, 4000, 8000, 15000, 30000];

/**
 * How many times one request will trade in its guest before giving up. Both the 401 and the
 * 429 path are bounded by this: an unbounded 401 loop would spin forever if Medal decided to
 * reject every token we're offered, and each spin is a fresh sign-up against a rate limit.
 */
const MAX_GUEST_ROTATIONS = 20;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Seconds Medal asked us to wait, from a `retry-after` header, or null if it didn't say.
 *
 * Medal sends it on the clip-page rate limit ("retry-after: 10"), and waiting exactly that long
 * is both faster and politer than guessing: the limit is a fixed window, so retrying early just
 * spends another request to be told no again.
 */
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
 */
export async function fetchWithRetry(url, options = {}) {
  const {
    retryStatuses = TRANSIENT_STATUSES,
    retryDelays = RETRY_DELAYS_MS,
    maxRetryWaitMs = Math.max(...retryDelays),
    honorRetryAfter = false,
    ...init
  } = options;

  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(url, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!retryStatuses.has(response.status) || attempt === retryDelays.length) return response;

      // Ask the server how long, when it's willing to say: its window is fixed, so an early
      // retry is a wasted request. Drained so the socket goes back to the pool.
      const asked = honorRetryAfter ? retryAfterSeconds(response) : null;
      await drainBody(response);
      if (asked !== null) {
        await sleep(Math.min(asked * 1000, maxRetryWaitMs));
        continue;
      }
    } catch (error) {
      if (attempt === retryDelays.length) throw error;
    }
    await sleep(retryDelays[attempt]);
  }
}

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

const GUEST_FILE = join(tmpdir(), "badge-guest.json");
const GUEST_POOL_SIZE = 4; // enough spares to cover a couple of concurrent scrapes

/**
 * How many requests a guest will serve before Medal starts answering 429. Measured against the
 * live API: a guest served exactly twelve content calls and the thirteenth was throttled.
 *
 * The number is only an estimate — it's what one host saw — so it's used to rotate *before*
 * guessing wrong, never to trust a guest past it. A guest that 429s anyway is still replaced.
 */
const GUEST_REQUEST_BUDGET = 12;

// The file holds live API keys, so it's created owner-only. tmpdir() is already 0700 on
// Linux/macOS, but that isn't guaranteed everywhere.
const OWNER_ONLY = { mode: 0o600 };

const guestPool = readCachedGuests();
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

function writeCachedGuests(guests) {
  try {
    mkdirSync(tmpdir(), { recursive: true });
    const saved = guests.map(({ token, used }) => {
      const [userId, key] = token.split(",");
      return { userId, key, used };
    });
    writeFileSync(GUEST_FILE, JSON.stringify(saved), OWNER_ONLY);
  } catch {
    // A missing cache only costs a fresh sign-up next restart.
  }
}

/** Create a throwaway guest account and return its "userId,key" auth token. */
async function createGuest() {
  const response = await fetchWithRetry(`${API}/users`, {
    method: "POST",
    headers: apiHeaders({ "content-type": "application/json" }),
    body: JSON.stringify({ userName: "guest", email: "guest", password: randomUUID() }),
    retryStatuses: SIGNUP_RETRY_STATUSES,
    retryDelays: SIGNUP_DELAYS_MS,
  });
  if (!response.ok) throw new Error(`guest sign-up was rejected (HTTP ${response.status})`);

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
 */
async function takeGuest() {
  for (;;) {
    let best = -1;
    for (let i = 0; i < guestPool.length; i++) {
      if (best === -1 || guestPool[i].used < guestPool[best].used) best = i;
    }
    if (best !== -1) {
      const [guest] = guestPool.splice(best, 1);
      return guest;
    }

    if (!makingGuest) {
      makingGuest = (async () => {
        try {
          guestPool.push({ token: await createGuest(), used: 0 });
        } finally {
          makingGuest = null;
        }
      })();
    }
    await makingGuest;
  }
}

// ---- Sessions ------------------------------------------------------------

/**
 * A walk's handle on one guest. Walks that run in parallel each hold their own session, so
 * one walk burning its budget can't rotate a guest out from under another walk mid-request.
 *
 * `used` is how many requests the guest in hand has answered, carried across rotations so a
 * session that inherits a half-spent guest doesn't treat it as fresh.
 */
export function createSession() {
  return { token: "", used: 0, signingUp: null };
}

/**
 * The token to retry with, drawing a guest once even if several requests on this session hit the
 * throttle at the same moment.
 */
function newGuest(session) {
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
  return session.signingUp;
}

/**
 * Hands a session's guest back to the pool once its walk is done. Guests are good for roughly a
 * dozen requests and a walk usually stops with several left — a walk that meets the other window
 * early, or a profile that ends on a short page, leaves a half-spent guest behind. Recycling
 * those is what keeps back-to-back scrapes off the sign-up endpoint, which is the part that
 * actually throttles.
 *
 * A guest that has spent its whole budget goes the other way. It looks like a spare and is
 * accepted by nothing; handing it back only moves the wall of 429s to whoever draws it next,
 * which is the single most expensive thing this pool can do.
 */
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
 */
export async function apiGet(path, session = createSession()) {
  for (let rotation = 0; ; rotation++) {
    if (!session.token || session.used >= GUEST_REQUEST_BUDGET) await newGuest(session);

    session.used++;
    const response = await fetchWithRetry(`${API}/${path}`, {
      headers: apiHeaders({ "x-authentication": session.token }),
    });

    const throttled = response.status === 401 || response.status === 429;
    if (!throttled || rotation === MAX_GUEST_ROTATIONS) return response;

    await drainBody(response);
    session.used = GUEST_REQUEST_BUDGET; // this guest answered its last thing
  }
}
