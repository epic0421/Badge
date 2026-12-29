// @ts-check

import { isMedalFetchUrl } from "../../shared/medal-links.js";
import { drainBody } from "../utils/response.js";
import { redactUrl } from "../log.js";

const MAX_REDIRECTS = 5;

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
  const { followRedirects = true, ...requestInit } = init;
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
    current = next;
  }

  throw new TooManyMedalRedirectsError();
}
