// The headers every response carries, and the one that can't be a constant.

/**
 * The Content-Security-Policy, minus the `script-src` directive.
 *
 * `script-src` is filled in per response because index.html has three inline tags — the import
 * map and two boot scripts that run before the module loads, which is the only way the Advanced
 * panel is already open and already the right height on the first paint after a reload. A nonce is
 * what lets those three run without `'unsafe-inline'`, which would license every inline script a
 * future injection could add.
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
 */
export function contentSecurityPolicy(nonce) {
  const scriptSrc = nonce ? `script-src 'self' 'nonce-${nonce}'` : "script-src 'self'";
  return [CSP_BASE[0], scriptSrc, ...CSP_BASE.slice(1)].join("; ");
}

/**
 * The headers that never vary. `content-security-policy` is deliberately absent — the caller must
 * add it with contentSecurityPolicy(), because a fixed value here would reintroduce 'unsafe-inline'
 * for the one file that needs a nonce, or forbid the page's own boot scripts everywhere else.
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
