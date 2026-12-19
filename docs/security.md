# Security

The server fetches from the internet on the user's behalf, and writes what it gets to disk, so its
threat model is mostly about *not* becoming a general-purpose fetcher and *not* letting another
website drive it. Each control below is enforced in code, not by convention.

---

## Outbound requests are confined to Medal

Badge talks to exactly two hosts, and never to anything else: `medal.tv` and `cdn.medal.tv`. Both must
be https on the default port. The explicit port check matters: `https://cdn.medal.tv:4443/` has the
right hostname but is a different service, and `http://cdn.medal.tv/` is plain-text and spoofable.

The two hosts are not interchangeable, and the split is what makes the confinement worth having:
`cdn.medal.tv` is the only place video bytes are ever read from, while `medal.tv` is only ever asked
for JSON and HTML. The calls to `medal.tv` are these, plus whatever redirect endpoint a clip page's own
`og:video` names (see below):

| Call | Why |
| --- | --- |
| `POST /api/users` | signs up a throwaway guest account, to get the token the content API wants |
| `GET /api/content?userId=…` | a profile's clip list, a page at a time, through the guest token |
| `GET /api/users/<id>/categories` | the games a profile follows, used to aim that walk |
| `GET /api/content/<id>` | one clip's title, author, date and video url |
| `GET /api/content/<id>/socialVideoUrl` | the real file for a clip Medal shows as login-only |
| `GET /clips/<id>` | a clip page, when the API has nothing — read for its JSON-LD and meta tags |
| `GET /u/<name>` | a profile page, scraped for its clip list |

`cdn.medal.tv` then gets the video itself, and only ever as a GET: the ranged pieces that are
reassembled into the file, the single un-ranged GET that replaces them when a range comes back
mismatched, and the one-byte `bytes=0-0` request that measures a clip's size before anything is
queued. Nothing else is requested from it, and nothing is ever *sent* to it.

Redirects are followed with `redirect: "manual"` so every hop is checked. A hop off those hosts is an
error, not a "keep going": a clip url comes from Medal's API or from a Medal page's markup and is then
written to disk, so following a bounce to an arbitrary host would mean fetching from — and possibly
saving bytes from — somewhere else entirely.

That last point is why the per-hop rule is not just "the final host is the CDN". `og:video` on a clip
page is a url Badge *reads* rather than one it was given, so it is treated as untrusted input: the
walk from it is refused at the first hop that names a host outside Medal, before anything is fetched
from it.

The allow-list lives in `src/cdn/client.js`, deliberately next to the fetch that uses it, which is
what makes it hard to bypass. Every path into that fetch goes through it — the save job checks the
clip's url before writing it, and re-checks any url it recovers from Medal afterwards. The walk that
starts from a clip page's own markup is gated separately, by `isMedalFetchUrl` in
`shared/medal-links.js`.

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
sees it. It rejects a request whose `Origin` doesn't name this server, or whose `Sec-Fetch-Site` says
`cross-site`/`cross-origin`, and requires `content-type: application/json` on every `POST`.

"Names this server" means the same hostname, and — when the request's `Host` header carried a port —
the same port. The port half is what stops a second web app the user also runs on the same machine:
a page at `http://localhost:3000` shares Badge's hostname, so a hostname-only comparison would let
that page drive Badge. A `Host` with no port (which is what a TLS-terminating reverse proxy forwards)
means the port isn't this server's to check, so a proxied install still works. The scheme is never
compared, for the same reason.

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

## The clip queue

The queue the page works on is held in the server's memory, so a reload keeps it and a second tab opens
onto the same list — and a restart empties it, because nothing about it is written to disk. There is one
queue per server instance and no login: the app binds to loopback by default, so whoever can reach the
port is already the same person. The links box's draft is held the same way, for the same reason.

It used to be keyed to a random id in a `badge_client` cookie, so each browser had its own list. That
bought one thing — Chrome and Firefox on one machine didn't share — and cost a cookie, a
per-client cap, an idle sweep, and the reasoning to keep them honest. With no login anywhere, the
cookie was a second lock on a door the cross-site gate already holds shut. It also used to be a file in
`DATA_DIR`, which is what made a queue outlive the machine it was meant for.

The cross-site gate is what protects the queue now: a hostile page can't get a JSON `POST` or
`DELETE` through, so it can't change what's on screen. See the section above.

What the queue is *not* is authentication. Anyone who can reach the port can read and write it, which
is why the port is loopback-only by default. See below.

---

## Responses carry a locked-down CSP

Plus the usual `nosniff`, `X-Frame-Options`, `referrer-policy` and `permissions-policy` headers,
applied before any handler can write — so even a 404 carries them.

This is defence in depth rather than the main line: the app builds its DOM with `textContent` and
never evals, so there's no injection point to close today. But a fixed CSP means a future mistake
gets caught in the console instead of in production, and it costs nothing.

`script-src` is `'self'` plus a per-response nonce. The nonce exists because `index.html` carries
three inline tags: the import map that lets the module files use `@shared/` and `@app/` specifiers,
and two short scripts that paint the queue's first frame from what the server already knows (so a
reload doesn't shift the layout while the page asks). Each response mints a fresh nonce, stamps it on
all three and names it in the header, so no *other* inline script is ever allowed. Every other file
(CSS, JS, JSON, even a 404) gets `script-src 'self'` with no nonce at all, because none of them
legitimately contain inline script. Everything else is locked to this origin; thumbnails are allowed
from `https://*.medal.tv` because that's where they live.

---

## Anything pasted into an href is vetted

`medalPageUrl()` in `shared/medal-links.js` returns an empty string for anything that isn't a plain
`https://medal.tv/…` url, or that carries whitespace, control characters or quotes. An href is a
classic injection point, and the value comes from whatever was pasted or from Medal's API.

The same care applies to the filenames the `/download` route writes. They're built on the server from
a clip's `game`, `username` and `title`, and every part is cleaned on the way in: path separators and
control characters are stripped, leading dots are removed (a bare `.` or `..` would be a traversal),
and `.mp4` is appended when missing — so a hostile clip field can never write outside the output
folder. `uniqueFileName` in `src/jobs/download-jobs.js` repeats the same stripping as a backstop,
because it's the last thing to touch the name before the write.

`GET`/`PUT /filename-settings` is the one endpoint that writes to disk, and it's the most tightly
bounded: a 4 KiB body cap, a fixed set of five part names and five date formats, and validation before
anything is stored — so the only thing a caller can put in `settings.json` is a template the naming
code already knows how to render. The file is written to a temp path and renamed, and a file that can't
be parsed is moved aside rather than overwritten.

---

## Request bodies are bounded

Every `POST` has a byte cap, and the limit is counted in bytes rather than characters so the cap
means what it says. Chunks are collected as Buffers and decoded once at the end — concatenating
them into a string instead would corrupt any multi-byte character straddling two chunks, silently
mangling non-ASCII profile names.

---

## Requests are rate limited

One token bucket per client address, refilled continuously: a client is allowed
`RATE_LIMIT_PER_SECOND` requests a second on average, with a burst of `RATE_LIMIT_BURST` up front so a
normal page load is invisible to it. A client that spends its burst is answered `429` with a
`Retry-After`.

The realistic case isn't an attacker — it's the page's own poll loop. A tab that never notices its job
ended, or a few dozen tabs each polling on a timer, can otherwise become the only thing the server does.

The bucket is keyed by the **socket address**, deliberately not by `X-Forwarded-For`: a header here is a
header a client chooses, so it could send a different value per request and never fill a bucket, or send
someone else's and throttle them instead. Behind a reverse proxy the ceiling therefore applies per proxy
rather than per client — the safe direction to be wrong in. See
[Rate limiting](configuration.md#rate-limiting).

Because the key is the socket address, a client that reaches the server over both `127.0.0.1` and `::1`
gets two independent buckets. Harmless for a localhost tool, but worth knowing if you ever lean on the
ceiling.

`GET /healthz` is exempt, so a container runtime or an external monitor can't be throttled into
restarting a healthy container.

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
- **The queue is unauthenticated.** There is one queue, and anyone who can reach the port can read it,
  change it, or clear it. That's a nuisance on a shared machine, not a leak of anything secret —
  the queue is a working list of clip links, and the clips themselves are public on Medal. It's another
  reason the published port is the thing to keep at `127.0.0.1`.
- **Long-running jobs are visible to anyone who can reach the port.** A fetch or a save is addressable
  by id, and `GET /download` or `GET /add` *without* an id names whichever job is
  running — that's how a reloaded page finds its own work. So a client on the same network can ask
  what's in flight and watch its progress. Stopping one still requires its id, which is random and
  not guessable (24 hex digits for both) and is never published
  anywhere — a `GET` that names no job answers the running one but never says what its id is. If you
  expose the port, the reverse proxy in front of it is what keeps this private.

---

[← Deployment](deployment.md) · [Development →](development.md)
