// Small helpers shared by the POST endpoints and the router.

import { isIP } from "node:net";

const DEFAULT_MAX_BODY_BYTES = 1_000_000;

/** Thrown when a request exceeds its body limit, so the caller can answer 413 rather than 400. */
export class BodyTooLargeError extends Error {
  constructor() {
    super("body too large");
    this.name = "BodyTooLargeError";
  }
}

/**
 * Reads a request body, refusing anything over `maxBytes` so a huge POST can't exhaust memory.
 *
 * Chunks are collected as Buffers and decoded once at the end: concatenating them into a
 * string instead corrupts any multi-byte character that happens to straddle two chunks, which
 * silently mangles non-ASCII profile names ("João" arriving split as "Jo??o"). The limit is
 * also counted in bytes rather than characters, so the cap means what it says.
 */
export async function readRequestBody(request, maxBytes = DEFAULT_MAX_BODY_BYTES) {
  const chunks = [];
  let received = 0;

  for await (const chunk of request) {
    received += chunk.length;
    if (received > maxBytes) throw new BodyTooLargeError();
    chunks.push(chunk);
  }

  return Buffer.concat(chunks).toString("utf8");
}

/**
 * The parsed JSON body, or null when it's absent or malformed. `validate` can reject a
 * well-formed but unusable payload (a missing `urls` array, say) the same way.
 */
export async function readJsonBody(request, { maxBytes = DEFAULT_MAX_BODY_BYTES, validate = () => true } = {}) {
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

export function sendJson(response, payload, status = 200) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  response.end(body);
}

/** A plain-text failure. Handlers use this for anything the browser should show as-is. */
export function sendError(response, status, message) {
  response.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(message);
}

/**
 * Opens a newline-delimited JSON response: the shape every streaming endpoint here answers with,
 * one JSON object per line flushed as soon as it's ready so the browser can paint progress rather
 * than wait for the slowest item.
 *
 * `no-store` because progress is never a cacheable thing; `x-accel-buffering: no` defeats any
 * reverse proxy that would otherwise hold the early lines back until the response finished.
 */
export function openNdjsonStream(response) {
  response.writeHead(200, {
    "content-type": "application/x-ndjson",
    "cache-control": "no-store",
    "x-accel-buffering": "no",
  });
}

/** Writes one ndjson record, ignoring a response the viewer has already hung up on. */
export function writeNdjson(response, payload) {
  if (payload && !response.writableEnded) response.write(`${JSON.stringify(payload)}\n`);
}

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
 * It exists because "is anything running?" and "where's the job I asked about?" are different
 * questions, and only the second one has failed when the answer is nothing: a page asks the first
 * one on a timer, and a `404` on every tick shows up as a console error in every open tab.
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
 * True when `host` is a literal IP address rather than a DNS name. Used to decide whether a
 * request reached us by address (a bare `http://127.0.0.1:21475/`) or through a name that can
 * be checked against the allow-list.
 */
export function isIpLiteral(host) {
  if (!host) return false;
  // A bracketed IPv6 keeps its port inside the brackets, so peel the two apart separately —
  // stripping a trailing ":digits" first would eat the last group of "::1".
  const bracketed = /^\[([^\]]*)\](?::\d+)?$/.exec(host);
  if (bracketed) return isIP(bracketed[1]) === 6;
  // An IPv4 literal is unambiguous either with or without its port.
  return isIP(host) !== 0 || isIP(host.replace(/:\d+$/, "")) !== 0;
}
