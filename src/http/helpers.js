// @ts-check
// Small helpers shared by the POST endpoints and the router.

import { isIP } from "node:net";

const DEFAULT_MAX_BODY_BYTES = 1_000_000;

/**
 * How much of an already-refused body is still worth reading before the connection is dropped.
 *
 * Draining exists to keep the connection usable, so it's worth doing for a client that overshot by
 * a little. A client that keeps streaming is not going to stop, and the refusal is already on the
 * wire — so past this much discarded, the socket is cut instead. Generous because it's counted in
 * addition to the endpoint's own limit, and because the bytes are discarded rather than buffered.
 *
 * Exported so the cutoff is a number a test can reason about rather than one it has to guess; the
 * ceiling is overridable per call (see `discardRequestBody`) precisely so the behaviour can be
 * exercised without writing 32MB through a socket.
 */
export const MAX_DISCARDED_BYTES = 32 * 1024 * 1024;

/** Thrown when a request exceeds its body limit, so the caller can answer 413 rather than 400. */
export class BodyTooLargeError extends Error {
  constructor() {
    super("body too large");
    this.name = "BodyTooLargeError";
  }
}

/**
 * Throws away the rest of a body that has already been refused.
 *
 * The problem this solves: a request stream left *paused* is not a finished one. The unread bytes are
 * still in the socket, the server has stopped reading for backpressure, and Node can only reuse the
 * connection once the body is consumed — so an oversized POST used to cost the client its keep-alive
 * connection, and a client still writing when the connection was torn down saw a reset where the 413
 * should have been.
 *
 * So the remainder is read and dropped rather than awaited: the caller answers 413 straight away and
 * the drain runs behind the response. Nothing accumulates, because nothing is kept.
 *
 * The ceiling is what bounds the exposure. Draining exists for a client that overshot by a little; a
 * client that streams forever would be fed forever, and the refusal is already on the wire — so past
 * this much discarded the socket is cut instead. Generous because it's counted *in addition to* the
 * endpoint's own limit, and because by the time it can be reached the 413 has long since been flushed.
 *
 * Deliberately not awaited, so it must never throw into the void: every failure here is a client that
 * has already been refused.
 */
/**
 * @param {import("node:http").IncomingMessage} request
 * @param {{ maxDiscardedBytes?: number }} [options]
 */
export function discardRequestBody(request, { maxDiscardedBytes = MAX_DISCARDED_BYTES } = {}) {
  let discarded = 0;
  /** @param {Buffer|string} chunk */
  const onData = (chunk) => {
    discarded += chunk.length;
    if (discarded > maxDiscardedBytes) request.destroy();
  };
  request.on("data", onData);
  // A client that hangs up mid-drain is the common case, and it's not an error: the 413 is already
  // written. Drop the listener so a reused stream (a test's fake request) can't double-count.
  request.once("close", () => request.removeListener("data", onData));
  request.resume();
}

/**
 * Reads a request body, refusing anything over `maxBytes` so a huge POST can't exhaust memory.
 *
 * Chunks are collected as Buffers and decoded once at the end: concatenating them into a string
 * corrupts any multi-byte character straddling two chunks. The limit is counted in bytes rather than
 * characters, so the cap means what it says.
 */
/**
 * @param {import("node:http").IncomingMessage} request
 * @param {number} [maxBytes]
 * @returns {Promise<string>}
 */
export async function readRequestBody(request, maxBytes = DEFAULT_MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = [];
    let received = 0;
    let settled = false;

    // Plain listeners rather than `for await`. An async iterator that is abandoned without `return()`
    // keeps the stream's read state to itself, and a stream in that state delivers nothing to
    // `resume()` or a later `data` listener — so the `discardRequestBody` below would read zero bytes,
    // the unread remainder would keep the socket paused, and the client's *next* request on that
    // keep-alive connection would never be parsed at all.
    /** @param {Buffer} value */
    const onData = (value) => {
      received += value.length;
      if (received > maxBytes) {
        if (settled) return;
        settled = true;
        request.removeListener("data", onData);
        // Only this one is ours to clean up. Any other failure means the stream died by itself, and
        // there's nothing left to drain.
        discardRequestBody(request);
        reject(new BodyTooLargeError());
        return;
      }
      chunks.push(value);
    };
    const finish = (/** @type {() => void} */ fn) => {
      if (settled) return;
      settled = true;
      request.removeListener("data", onData);
      fn();
    };

    request.on("data", onData);
    request.once("end", () => finish(() => resolve(Buffer.concat(chunks).toString("utf8"))));
    request.once("error", (error) => finish(() => reject(error)));
  });
}

/**
 * The parsed JSON body, or null when it's absent or malformed. `validate` can reject a
 * well-formed but unusable payload (a missing `urls` array, say) the same way.
 *
 * @param {import("node:http").IncomingMessage} request
 * @param {{ maxBytes?: number, validate?: (value: any) => boolean }} [options]
 * @returns {Promise<any>}
 */
export async function readJsonBody(
  request,
  { maxBytes = DEFAULT_MAX_BODY_BYTES, validate = (/** @type {any} */ _value) => true } = {},
) {
  let text;
  try {
    text = await readRequestBody(request, maxBytes);
  } catch (error) {
    if (error instanceof BodyTooLargeError) throw error;
    return null; // a body that never arrived, or died part way through
  }

  try {
    const parsed = JSON.parse(text);
    return validate(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function sendJson(
  /** @type {import("node:http").ServerResponse} */ response,
  /** @type {any} */ payload,
  /** @type {number} */ status = 200,
) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  response.end(body);
}

/** A plain-text failure. Handlers use this for anything the browser should show as-is. */
export function sendError(
  /** @type {import("node:http").ServerResponse} */ response,
  /** @type {number} */ status,
  /** @type {string} */ message,
) {
  response.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(message);
}

// Job ids are hex from crypto.randomBytes; anything else is a typo or a probe, not a job. Both job
// routes mint them the same way, so they test them the same way.
export const JOB_ID = /^[0-9a-f]{24}$/;

// What "is anything running?" answers when nothing is. A `200` carrying `idle`, not a `404`: a page
// asks on a timer, and a 404 on every tick is a console error in every open tab.
export function idleSnapshot() {
  return { idle: true, running: false };
}

// The one refusal that isn't the caller's fault and isn't permanent either, so the two job routes
// word it identically.
export const STOPPING_MESSAGE = "This server is stopping. Try again once it has restarted.";

/**
 * Picks the job a `GET /<endpoint>` or `DELETE /<endpoint>` is asking about, from its `?job=`
 * parameter, and answers the request itself when there's nothing to attach to (returning null).
 *
 * With `requireId`, the parameter is mandatory and there's no fallback — that's a cancel, where
 * "whichever job is running" could stop work a different tab started a moment ago. Without it, an
 * omitted parameter means "the one running right now", which is how a page that reloaded and lost
 * the id finds its way back to its own job.
 *
 * `find`, `running`, `pattern` and the two nouns come from the caller so this stays independent of
 * either job store; only the wording differs between them. `noun` names the work ("profile fetch"),
 * `idNoun` the shorter form that reads well inside "Expected ?job=<<idNoun> id>".
 *
 * `idle`, when given, is what a `GET` that named no job is answered with when nothing is running.
 * "Is anything running?" and "where's the job I asked about?" are different questions, and only the
 * second has failed when the answer is nothing: a page asks the first on a timer, and a `404` on
 * every tick shows up as a console error in every open tab.
 *
 * @template {object} J The job type the route's store holds.
 * @param {URL | null | undefined} url
 * @param {import("node:http").ServerResponse} response
 * @param {{
 *   find: (id: string) => J | null,
 *   running: () => J | null,
 *   pattern: RegExp,
 *   noun: string,
 *   idNoun?: string,
 *   requireId?: boolean,
 *   idle?: () => object,
 * }} options
 * @returns {J | null}
 */
export function resolveJobParam(url, response, { find, running, pattern, noun, idNoun = noun, requireId = false, idle }) {
  const requested = url?.searchParams?.get("job") ?? "";

  if (requireId) {
    if (!requested || !pattern.test(requested)) {
      sendError(response, 400, `Expected ?job=<${idNoun} id>.`);
      return null;
    }
    const job = find(requested);
    if (!job) {
      sendError(response, 404, `That ${noun} is finished and forgotten.`);
      return null;
    }
    return job;
  }

  if (requested && !pattern.test(requested)) {
    sendError(response, 400, `That doesn't look like a ${idNoun} id.`);
    return null;
  }

  const job = requested ? find(requested) : running();
  if (!job) {
    if (!requested && idle) sendJson(response, idle());
    else sendError(response, 404, requested ? `That ${noun} is finished and forgotten.` : `No ${noun} is running.`);
    return null;
  }
  return job;
}

/**
 * The hostname a request arrived for, without its port — the one normalisation both the Host
 * allow-list and the cross-site gate compare against, so the two agree about what "this server" is
 * called.
 *
 * Bracketed IPv6 is unwrapped (`[::1]:21475` -> `::1`) because a Host header carries the brackets
 * while a URL's `hostname` does not, so comparing the two raw means an IPv6 install never matches
 * itself. Trimming is here because a header value with stray spaces is a thing proxies produce.
 *
 * An address with more than one colon outside brackets is a bare IPv6, which cannot carry a port at
 * all — HTTP requires brackets for that — so it is returned whole. Stripping `:digits` from it would
 * turn `::1` into `:`, which matches nothing; that matters because an allow-list entry is written
 * through this too, and `ALLOWED_HOSTS=::1` has to mean what `::1` says.
 *
 * @param {string} [header] The raw `Host` header, or an allow-list entry.
 */
export function hostWithoutPort(header) {
  if (!header) return "";
  const host = header.toLowerCase().trim();
  const bracketed = /^\[([^\]]*)\](?::\d+)?$/.exec(host);
  if (bracketed) return bracketed[1];
  if ((host.match(/:/g) ?? []).length > 1) return host;
  return host.replace(/:\d+$/, "");
}

/**
 * True when `host` is a literal IP address rather than a DNS name. Used to decide whether a
 * request reached us by address (a bare `http://127.0.0.1:21475/`) or through a name that can
 * be checked against the allow-list.
 *
 * @param {string} host
 */
export function isIpLiteral(host) {
  if (!host) return false;
  // A bracketed IPv6 keeps its port inside the brackets, so peel the two apart separately —
  // stripping a trailing ":digits" first would eat the last group of "::1".
  const bracketed = /^\[([^\]]*)\](?::\d+)?$/.exec(host);
  if (bracketed) return isIP(bracketed[1]) === 6;
  return isIP(host) !== 0 || isIP(host.replace(/:\d+$/, "")) !== 0;
}
