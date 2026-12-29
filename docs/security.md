# Security

Badge has no login. Its default loopback bind reduces exposure, but anyone who can reach the port can
use the app. Do not expose it to an untrusted network without authentication or a suitable reverse
proxy.

## Outbound requests

The server fetches only from `medal.tv` and `cdn.medal.tv`, using HTTPS on the default port. Medal
page/API redirects and CDN redirects are followed manually and every hop is checked; an off-host
redirect is refused. Redirect targets must also be usable video URLs, not merely an allowed CDN host.
A cross-origin hop never receives authentication, cookie, or other credential headers; credentialed
POST/PUT-style requests are refused rather than resending their bodies. Video bytes are accepted only
from the CDN allow-list, and stored video URLs must be usable CDN files rather than stand-ins or share
renders. This prevents the app from becoming a general-purpose proxy.

Medal HTML and JSON responses are read with an 8 MiB ceiling. The limit is enforced while streaming,
so a missing or false `Content-Length` cannot bypass it; oversized responses are rejected and cancelled.

## Static files

Static paths are resolved and checked for containment both before and after following symlinks. Path
traversal, malformed escapes, NUL bytes, and links escaping `public/` or `shared/` are refused.

Persisted settings, guest tokens, debug dumps, and download temporaries use owner-only files. State
writes use a new exclusive temporary file followed by an atomic rename; download temporaries are
created exclusively. Pre-existing symlinks or hard links at a temporary file name cannot redirect the
write into another file; debug-dump symlinks are refused outright.

## Browser write gates

The `Host` header is allow-listed; localhost and IP literals are always accepted. For `POST`, `PUT`,
`PATCH`, and `DELETE`, an `Origin` header, when present, must match the request host (including the
port when the `Host` header includes one). If `Origin` is absent, a `Sec-Fetch-Site` value of
`cross-site` or `cross-origin` is rejected; requests with neither header are not rejected by this
browser gate. `POST` and `PUT` additionally require `content-type: application/json`, preventing
cross-site form writes; `DELETE` does not require a JSON body. `GET /healthz` is the fixed liveness
exception and exposes no state.

## Response headers

Every response receives `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`,
`Referrer-Policy: no-referrer`, a restrictive `Permissions-Policy`, and
`Cross-Origin-Opener-Policy: same-origin`. The CSP uses `default-src 'self'`; the HTML import map is
allowed by a per-response nonce, while other responses use `script-src 'self'`.

## Rate limiting

The default token bucket allows 30 requests per second with a burst of 200 per remote address. It
returns `429` with `Retry-After`. The limiter is keyed by socket address, so a reverse proxy can make
clients share a bucket. Setting `RATE_LIMIT_PER_SECOND=0` or `off` disables it. The exemption is
exactly `GET /healthz`; `HEAD` and other methods are not exempt.

## Operational limits

Host allow-listing and origin checks are browser defenses, not authentication. IP literals are always
accepted, and a proxy can make all clients appear to come from one address. Keep the default loopback
bind unless you have a deliberate, authenticated deployment.
