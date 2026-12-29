// @ts-check

import { isMedalFetchUrl } from "../../shared/medal-links.js";
import { drainBody } from "../utils/response.js";
import { redactUrl } from "../log.js";

const MAX_REDIRECTS = 5;
const CREDENTIAL_HEADERS = ["authorization", "proxy-authorization", "cookie", "x-authentication"];

/**
 * A redirect to another origin must not carry credentials or a request body with it. GET/HEAD
 * requests can continue after their credential headers are removed; other requests are refused.
 *
 * @param {RequestInit} init
 * @param {string} from
 * @param {string} to
 * @returns {RequestInit | null}
 */
function initForRedirect(init, from, to) {
  if (new URL(from).origin === new URL(to).origin) return init;
  const method = (init.method ?? "GET").toUpperCase();
  if (init.body != null || (method !== "GET" && method !== "HEAD")) return null;
  const headers = new Headers(init.headers);
  for (const name of CREDENTIAL_HEADERS) headers.delete(name);
  return { ...init, headers };
}

/** Raised when a Medal response tries to send the server off the outbound allow-list. */
export class DisallowedMedalRedirectError extends Error {
  /** @param {string} where */
  constructor(where) {
    super(`Medal redirected off-host to ${redactUrl(where)}`);
    this.name = "DisallowedMedalRedirectError";
  }
}

/** Raised when a Medal response keeps redirecting without producing a response. */
export class TooManyMedalRedirectsError extends Error {
  constructor() {
    super("Medal redirected too many times");
    this.name = "TooManyMedalRedirectsError";
  }
}

/**
 * Fetch a Medal URL, following redirects only while every hop stays on Medal's HTTPS hosts.
 * The initial URL is checked too, so this helper cannot be used as a general-purpose proxy.
 *
 * `followRedirects: false` returns the first response, including a 3xx, for callers that need to
 * inspect a Location header themselves. Every redirect body is drained before the next hop.
 *
 * @param {string} url
 * @param {RequestInit & { followRedirects?: boolean }} [init]
 * @returns {Promise<Response>}
 */
export async function fetchMedal(url, init = {}) {
  const { followRedirects = true, ...initialRequestInit } = init;
  let requestInit = initialRequestInit;
  let current = url;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!isMedalFetchUrl(current)) throw new DisallowedMedalRedirectError(current);

    const response = await fetch(current, { ...requestInit, redirect: "manual" });
    const location = response.headers.get("location");
    const isRedirect = response.status >= 300 && response.status < 400 && location;
    if (!isRedirect || !followRedirects) {
      Object.defineProperty(response, "badgeFinalUrl", { value: current });
      return response;
    }

    await drainBody(response, { signal: requestInit.signal });
    let next;
    try {
      next = new URL(location, current).href;
    } catch {
      throw new DisallowedMedalRedirectError(location);
    }
    if (!isMedalFetchUrl(next)) throw new DisallowedMedalRedirectError(next);
    const redirected = initForRedirect(requestInit, current, next);
    if (!redirected) throw new DisallowedMedalRedirectError(next);
    requestInit = redirected;
    current = next;
  }

  throw new TooManyMedalRedirectsError();
}
