// @ts-check

/** Base CSP; script-src is added per response. */
const CSP_BASE = [
  "default-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: https://*.medal.tv",
  "connect-src 'self'",
  "media-src 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
];

/**
 * Build a CSP, allowing a nonce only when supplied.
 *
 * @param {string | null} [nonce]
 * @returns {string}
 */
export function contentSecurityPolicy(nonce) {
  const scriptSrc = nonce ? `script-src 'self' 'nonce-${nonce}'` : "script-src 'self'";
  const styleSrc = nonce ? `style-src 'self' 'nonce-${nonce}'` : "style-src 'self'";
  return [CSP_BASE[0], scriptSrc, styleSrc, ...CSP_BASE.slice(2)].join("; ");
}

/** Headers shared by every response. */
export const SECURITY_HEADERS_BASE = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
  "cross-origin-opener-policy": "same-origin",
};

/** Strict headers for responses without inline scripts. */
export const STRICT_SECURITY_HEADERS = {
  "content-security-policy": contentSecurityPolicy(null),
  ...SECURITY_HEADERS_BASE,
};
