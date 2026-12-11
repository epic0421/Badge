# Security

The server fetches from the internet on the user's behalf, and writes what it gets to disk, so its
threat model is mostly about *not* becoming a general-purpose fetcher and *not* letting another
website drive it. Each control below is enforced in code, not by convention.

---

## Outbound requests are confined to one host

The server only ever fetches `https://cdn.medal.tv/…` on the default port, and follows redirects
only while they stay on that host. The explicit port check matters: `https://cdn.medal.tv:4443/`
has the right hostname but is a different service, and `http://cdn.medal.tv/` is plain-text and
spoofable.

Redirects are followed with `redirect: "manual"` so every hop is checked. A hop off-host is an
error, not a "keep going": a clip url comes from Medal's API and is then written to disk, so
following a bounce to an arbitrary host would mean saving bytes from somewhere else into the
user's downloads folder.

The allow-list lives in `src/cdn/client.js`, deliberately next to the fetch that uses it, which is
what makes it hard to bypass. Every path into that fetch goes through it — the save job checks the
clip's url before writing it, and re-checks any url it recovers from Medal afterwards.

---

## Static files are confined to `public/` and `shared/`

The path is resolved and checked for containment *before* and *after* following symlinks, so a link
planted in `public/` can't point at `/etc/passwd`. Containment is compared with `path.relative`,
not `startsWith` — `/app/public` is a prefix of `/app/public-secret`, but `relative()` would say
`../public-secret/…`. Malformed escapes and NUL bytes are refused rather than crashed on.

---

## The `Host` header is allow-listed

`localhost` and IP literals are always accepted; anything else must be in `ALLOWED_HOSTS`.
This is a DNS-rebinding defence. Without it, a page on any site the user visits can point `fetch`
at `http://localhost:21475/download` and drive the server — the browser sends whatever Host the
attacker's DNS resolves to, so the only defence is to reject hosts we didn't expect.

In a rebinding attack the browser is told to talk to the attacker's own domain, so the header reads
`evil.test:21475` even though the address resolved to `127.0.0.1` — which is exactly what this check
catches. A request that reached us by address, or by the loopback name, is one the user aimed at
this machine deliberately, which is why those are exempt.

**What the `Host` check cannot do** is stop a page at `evil.test` from fetching
`http://localhost:21475/download` outright: there the header is legitimately `localhost`, so it
passes. That is a different question — *which website sent this* rather than *which server is being
addressed* — and it needs its own gate.

---

## Cross-site writes are refused

Every `POST`, `PUT`, `PATCH` and `DELETE` passes a gate in `src/http/access.js` before any handler
sees it. It rejects a request whose `Origin` doesn't name the host it arrived for, or whose
`Sec-Fetch-Site` says `cross-site`/`cross-origin`, and requires `content-type: application/json` on
every `POST`.

The content-type rule is the one that can't be worked around. A cross-origin form post can only ever
be `x-www-form-urlencoded`, `multipart/form-data` or `text/plain` — those are the only three a form
can produce, and they are exactly the ones that trigger no CORS preflight. Requiring JSON makes a
cross-site write *uncraftable* rather than merely unusual. The `data=<json>` body encoding
`/download` used to accept was removed for the same reason: it was the one shape that let a form
reach the handler.

`GET` and `HEAD` are not gated: they only read, and a cross-origin `GET` cannot be turned into a
write. A request carrying neither `Origin` nor `Sec-Fetch-Site` is allowed — that's `curl`, not a
browser, and the API is documented for `curl`. This is a browser defence, not authentication; see
"What this does *not*" below.

---

## The collection cookie

The clip grid the page shows is held on the server, keyed to *this browser*, so a reload keeps it and
a second tab opens onto the same list. The key is a random 16-byte id in a `badge_client` cookie that
the server mints on its first reply — no login, nothing for the user to do.

The flags are load-bearing rather than hygiene:

| Flag | What it buys |
| --- | --- |
| `HttpOnly` | the page never needs to read the id, only carry it — so a cross-site script can't exfiltrate it |
| `SameSite=Strict` | the browser withholds it from **every** cross-site request |
| `Path=/` | the download and status routes can tell who they're talking to too |

`SameSite=Strict` is the one that matters. It makes the collection unreachable from another website
outright: a hostile page posting at this server isn't even telling the server *which* collection to
overwrite, because it isn't sending the id that would answer that. It's a second lock on the same door
as the cross-site gate above — that one refuses the request, this one means the request has no target.

An id that arrives in a shape this module didn't issue is ignored and a fresh one minted, so a stale or
hand-made value is never treated as an identity. There's no `Secure` flag because the default install is
plain `http://localhost` and a `Secure` cookie would simply never be stored; behind a TLS-terminating
proxy, add it.

It's a **session** cookie — no `Expires`, no `Max-Age` — so it dies when the browser closes. That
matches what a collection is: a working list for this sitting-down, not a permanent record, and a
shared machine doesn't keep somebody's clip list after them.

What it is *not* is authentication. It's unguessable, so a page can't aim at someone else's collection,
but anyone who can reach the port can mint their own id and have their own. See below.

---

## Responses carry a locked-down CSP

Plus the usual `nosniff`, `X-Frame-Options`, `referrer-policy` and `permissions-policy` headers,
applied before any handler can write — so even a 404 carries them.

This is defence in depth rather than the main line: the app builds its DOM with `textContent` and
never evals, so there's no injection point to close today. But a fixed CSP means a future mistake
gets caught in the console instead of in production, and it costs nothing.

`script-src` is `'self'` plus a per-response nonce. The nonce exists because `index.html` carries
three inline scripts — the import map and two boot scripts that paint the Advanced panel before the
module loads (they avoid a visible flash on reload). Each response mints a fresh nonce, stamps it on
those three tags and names it in the header, so no *other* inline script is ever allowed. Every other
file (CSS, JS, JSON, even a 404) gets `script-src 'self'` with no nonce at all, because none of them
legitimately contain inline script. Everything else is locked to this origin; thumbnails are allowed
from `https://*.medal.tv` because that's where they live.

---

## Anything pasted into an href is vetted

`medalPageUrl()` in `shared/medal-links.js` returns an empty string for anything that isn't a plain
`https://medal.tv/…` url, or that carries whitespace, control characters or quotes. An href is a
classic injection point, and the value comes from whatever was pasted or from Medal's API.

The same care applies to the filenames the `/download` route writes: only the final path component
of a clip's `name` is used, path separators and control characters are stripped, leading dots are
removed (a bare `.` or `..` would be a traversal), and `.mp4` is appended when missing — so a
hostile name can never write outside the output folder.

---

## Request bodies are bounded

Every `POST` has a byte cap, and the limit is counted in bytes rather than characters so the cap
means what it says. Chunks are collected as Buffers and decoded once at the end — concatenating
them into a string instead would corrupt any multi-byte character straddling two chunks, silently
mangling non-ASCII profile names.

---

## The container runs unprivileged

No capabilities, `no-new-privileges`, a read-only root filesystem, and the image's built-in
`node` user. The guest-token cache is written owner-only (`0600`) because it holds live API keys.

These are the container's protections, so they apply when you run Badge in Docker (the default);
running it directly with Node skips them. Everything else on this page is enforced by the app and
applies either way. See [Running without Docker](deployment.md#running-without-docker).

---

## What this does *not* do

Worth stating plainly, so nobody is surprised:

- **No authentication.** Anyone who can reach the port can use the server as a Medal downloader.
  Outside Docker the app binds `127.0.0.1` unless you set `HOST`, so a plain `node server.js` is
  already loopback-only. Inside the container it binds every interface, because the container's own
  network namespace is the boundary there — so the *published* port is what decides who can reach it,
  and `BIND_ADDRESS` in `docker/.env` decides that. The Compose `ports:` line defaults it to
  `127.0.0.1`, so a missing or half-edited `.env` comes up loopback-only rather than open. To publish
  it on your LAN, set `BIND_ADDRESS=0.0.0.0` in `docker/.env`:

  ```yaml
  ports:
    - "0.0.0.0:21475:21475"
  ```

  Either way, widening it is a deliberate act, and the startup log says so when it happens. If you do
  want it reachable from a network, put a reverse proxy with auth in front.
- **No TLS.** Terminate TLS in front of it if this is ever exposed. The
  `cross-origin-opener-policy` header is only meaningful over `https`, and is set anyway so it's
  correct the moment it sits behind a TLS-terminating proxy.
- **No rate limiting of its own clients.** The server polices its own concurrency toward Medal, not
  requests arriving at it.
- **The collection store is small and unauthenticated.** It holds at most 8 browsers' grids, and anyone
  who can reach the port can mint an identity and fill a slot — evicting the least recently written
  collection when it does. That's a nuisance on a shared machine, not a leak: a newcomer gets an empty
  grid, never somebody else's. It's another reason the published port is the thing to keep at
  `127.0.0.1`.
- **Long-running jobs are visible to anyone who can reach the port.** A profile read or a save is
  addressable by id, and `GET /download` or `GET /profile` *without* an id names whichever job is
  running — that's how a reloaded page finds its own work. So a client on the same network can ask
  what's in flight and watch its progress. Stopping one still requires its id, which is random and
  not guessable (a UUID for a profile read, 24 hex digits for a save) and is never published
  anywhere — a `GET` that names no job answers the running one but never says what its id is. If you
  expose the port, the reverse proxy in front of it is what keeps this private.

---

[← Deployment](deployment.md) · [Development →](development.md)
