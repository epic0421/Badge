// @ts-check
// The headers every response carries, and the one that can't be a constant.

/**
 * The Content-Security-Policy, minus the `script-src` directive.
 *
 * `script-src` is filled in per response because index.html has one inline tag — the import map the
 * module files need for their `@shared/` and `@app/` specifiers. A nonce is what lets it run without
 * `'unsafe-inline'`, which would license every inline script a future injection could add.
 */
const CSP_BASE = [
  "default-src 'self'",
  "style-src 'self'",
  // Thumbnails come from Medal's CDN, so they have to be allowed by host.
  "img-src 'self' data: https://*.medal.tv",
  "connect-src 'self'",
  "media-src 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
];

/**
 * The CSP for a response that carries `nonce`, or for one that carries no inline script at all.
 *
 * With no nonce, `script-src` is `'self'` alone: a CSS or JSON file served out of public/ gets a
 * policy that forbids every inline script, which is strictly better than the page's.
 *
 * @param {string | null} [nonce]
 * @returns {string}
 */
export function contentSecurityPolicy(nonce) {
  const scriptSrc = nonce ? `script-src 'self' 'nonce-${nonce}'` : "script-src 'self'";
  return [CSP_BASE[0], scriptSrc, ...CSP_BASE.slice(1)].join("; ");
}

/**
 * The headers that never vary. `content-security-policy` is deliberately absent — the caller must
 * add it with contentSecurityPolicy(), because a fixed value here would reintroduce 'unsafe-inline'
 * for the one file that needs a nonce, or forbid the page's own import map everywhere else.
 */
export const SECURITY_HEADERS_BASE = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
  // Only meaningful over https; harmless over http, and correct the moment this sits behind a
  // TLS-terminating proxy.
  "cross-origin-opener-policy": "same-origin",
};

/**
 * The base set plus the strictest CSP the app can state (`script-src 'self'`, no nonce) — every
 * response that carries no inline script. server.js applies these to every request before any
 * handler runs, and static.js uses them for everything except the one nonce'd page, so both ends
 * agree on what "strict" means without either recomputing it.
 */
export const STRICT_SECURITY_HEADERS = {
  "content-security-policy": contentSecurityPolicy(null),
  ...SECURITY_HEADERS_BASE,
};
