# Security

Badge has no login. Its default loopback bind reduces exposure, but anyone who can reach the port can
use the app. Do not expose it to an untrusted network without authentication or a suitable reverse
proxy.

## Outbound requests

The server fetches only from `medal.tv` and `cdn.medal.tv`, using HTTPS on the default port. Redirects
are followed manually and every hop is checked; an off-host redirect is refused. Video bytes are
accepted only from the CDN allow-list. This prevents the app from becoming a general-purpose proxy.

## Static files

Static paths are resolved and checked for containment both before and after following symlinks. Path
traversal, malformed escapes, NUL bytes, and links escaping `public/` or `shared/` are refused.

## Browser write gates

The `Host` header is allow-listed; localhost and IP literals are always accepted. Unsafe browser
methods also require a same-origin `Origin` or a non-cross-site `Sec-Fetch-Site`. `POST` and `PUT`
require `content-type: application/json`, preventing cross-site form writes. `GET /healthz` is the
fixed liveness exception and exposes no state.

## Rate limiting

The default token bucket allows 30 requests per second with a burst of 200 per remote address. It
returns `429` with `Retry-After`. The limiter is keyed by socket address, so a reverse proxy can make
clients share a bucket. Setting `RATE_LIMIT_PER_SECOND=0` or `off` disables it; the health probe remains
exempt.

## Operational limits

Host allow-listing and origin checks are browser defenses, not authentication. IP literals are always
accepted, and a proxy can make all clients appear to come from one address. Keep the default loopback
bind unless you have a deliberate, authenticated deployment.
