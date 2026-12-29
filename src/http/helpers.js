// @ts-check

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
 * Drains a refused request body in the background so keep-alive connections can be reused.
 * The response is sent immediately; draining is deliberately not awaited and never throws.
 * Beyond `maxDiscardedBytes`, the socket is destroyed to bound work from a client that streams forever.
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

    /** @param {Buffer} value */
    const onData = (value) => {
      received += value.length;
      if (received > maxBytes) {
        if (settled) return;
        settled = true;
        request.removeListener("data", onData);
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
    return null;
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

export const JOB_ID = /^[0-9a-f]{24}$/;

export function idleSnapshot() {
  return { idle: true, running: false };
}

export const STOPPING_MESSAGE = "This server is stopping. Try again once it has restarted.";

/**
 * Resolves `?job=` for GET/DELETE. `requireId` makes it mandatory for cancellation; otherwise an
 * absent parameter selects the running job, while an explicitly empty or invalid id is an error.
 * The caller supplies the store lookup, pattern, and nouns so this helper remains store-independent.
 * `idle` answers a GET with no running job; a named missing job is a 404.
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
  const raw = url?.searchParams?.get("job");
  const requested = raw ?? "";
  const hasJobParam = raw !== null && raw !== undefined;

  if (requireId) {
    if (!hasJobParam || !pattern.test(requested)) {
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

  // An explicitly empty id is malformed, not a request for whichever job happens to be running.
  // Only an absent parameter gets the idle/running fallback.
  if (hasJobParam && !pattern.test(requested)) {
    sendError(response, 400, `That doesn't look like a ${idNoun} id.`);
    return null;
  }

  const job = hasJobParam ? find(requested) : running();
  if (!job) {
    if (!requested && idle) sendJson(response, idle());
    else sendError(response, 404, requested ? `That ${noun} is finished and forgotten.` : `No ${noun} is running.`);
    return null;
  }
  return job;
}

/**
 * Normalizes a Host/allow-list value for comparison: trims whitespace, unwraps bracketed IPv6,
 * and removes a port only from non-IPv6 hosts. Bare IPv6 is kept intact.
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
 * Returns whether `host` is an IP literal, including bracketed IPv6, for Host allow-list decisions.
 *
 * @param {string} host
 */
export function isIpLiteral(host) {
  if (!host) return false;
  const bracketed = /^\[([^\]]*)\](?::\d+)?$/.exec(host);
  if (bracketed) return isIP(bracketed[1]) === 6;
  return isIP(host) !== 0 || isIP(host.replace(/:\d+$/, "")) !== 0;
}
