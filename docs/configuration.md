# Configuration

All sixteen settings are optional — the app has a default for each. But `.env` itself is **required**
for Docker: `docker/compose.yml` declares it with `required: true`, so Compose stops with
`env file … not found` until you create it. It lives in the `docker` folder, beside the Compose files
that read it.

```bash
cd docker
cp .env.example .env
docker compose up
```

Omitting a variable is how you take a default. Leaving it *empty* is not the same thing, and for
four of them it's a startup error: `PORT`, `HOST`, `ALLOWED_HOSTS` and `TZ` abort with a message
naming the variable. A blank there is a half-edited file, not a choice — and a container that comes
up with a blank `PORT` looks healthy while refusing every request, which is far slower to diagnose
than a process that exits and says why. Delete the line instead of emptying it. `USER_AGENT` is the
one exception: a blank one falls back to the default user-agent, so emptying it is a harmless way to
ask for the default.

The counts and the port are checked as well as present-or-absent: `PORT` must be a whole number from
1 to 65535, and `CDN_CONNECTIONS`, `LOOKAHEAD`, `SAVE_CONCURRENCY` and `BUFFER_BYTES` must be whole
numbers inside their own ranges. A value outside them is a startup error naming the variable and the
range, rather than a number that gets quietly rounded, clamped, or handed to Node to reject with a
stack trace. `PORT=80800` becoming 65535 would publish the app on a port nobody asked for.

Running without Docker, `.env` plays no part; export the variables in the environment instead
(`PORT=8080 node server.js`).

Rows are in alphabetical order. The "In `.env.example`" column shows how each setting appears in the
example file: ✅ a live line, 💬 commented out with its default (uncomment to change), or ❌ left out
because the image already sets it to a value the container needs.

| Variable | Default | In `.env.example` | Meaning |
| --- | --- | --- | --- |
| `ALLOWED_HOSTS` | `localhost` | ✅ | Comma-separated hostnames accepted in the `Host` header. `localhost` and any IP literal are always accepted. Set this when you reach the server by a real hostname, or requests are refused as `bad host`. |
| `BUFFER_BYTES` | `50331648` (48 MB) | 💬 | Ceiling on pieces downloaded but not yet handed to the browser. |
| `CDN_CONNECTIONS` | `8` | 💬 | Ceiling on simultaneous CDN sockets (also the number of clips that can download at once). |
| `DATA_DIR` | `<app>/data` | ❌ | Where the server keeps its own files, separate from the clips. Two files live there: `settings.json`, holding the filename template the Settings drawer edits, and `badge-guest.json`, the pool of Medal guest tokens — both survive a restart, unlike the queue and the links box's draft, which are held in memory. Separate from `OUTPUT_DIR` so clearing your clips doesn't touch the server's own files, or vice versa. The Docker image sets this to `/data/state`, bind-mounted from `docker/state` on the host. |
| `DEBUG_DIR` | `<tmpdir>/badge-debug` | 💬 | Where a page that failed to parse is written. |
| `FETCH_TIMEOUT_MS` | `20000` | 💬 | How long Medal may take to answer before a request gives up. |
| `HOST` | `127.0.0.1` | ❌ | Interface to listen on. Loopback by default because the app has no login — see [Security](security.md#what-this-does-not-do). The Docker image sets `0.0.0.0`; which host interface the port reaches is `BIND_ADDRESS`. |
| `LOG_LEVEL` | `info` | 💬 | How much the server logs. See [Logging](#logging). |
| `LOOKAHEAD` | `8` | 💬 | How many byte-range pieces of one clip are fetched ahead of the browser. |
| `OUTPUT_DIR` | `<app>/downloads` | ❌ | Where downloaded clips are written. Each batch is saved in a dated subfolder (named for the fetch time in the browser's timezone), and each clip is its own `.mp4` inside it. The Docker image sets this to `/data/downloads`, bind-mounted from `docker/downloads` on the host, so it needs no configuration there. |
| `PORT` | `21475` | ✅ | Port to listen on. |
| `RATE_LIMIT_BURST` | `200` | 💬 | How many requests one client may make at once, before `RATE_LIMIT_PER_SECOND` takes over. A cold page load is roughly 40 requests, so this is several page loads' worth — a number small enough to trip on a first visit throttles every session. |
| `RATE_LIMIT_PER_SECOND` | `30` | 💬 | Sustained request rate one client is allowed. `0` (or `off`) turns the limiter off entirely rather than raising the ceiling. See [Rate limiting](#rate-limiting). |
| `SAVE_CONCURRENCY` | `4` | 💬 | How many clips `/download` writes to disk at once (still bounded by `CDN_CONNECTIONS`). |
| `TZ` | the machine's own zone | ✅ | Timezone the server reports dates in, and the one it uses for file dates and the batch folder stamp when the browser sends no timezone name. Outside Docker the default is whatever the machine already says; the container's own zone is UTC, which is why `.env.example` names one. An unrecognised name is reported and the default used. |
| `USER_AGENT` | desktop Chrome | 💬 | The `User-Agent` sent to Medal. |

Three more values appear in `.env` but are never read by the app, so they aren't in the table above:
`PUID` and `PGID` are Docker build args that renumber the image's `node` user (see
[Deployment](deployment.md#running-as-your-own-user)). `BIND_ADDRESS` is the one of the three that
`.env.example` ships as a real line, above `PORT`: it is interpolated into the Compose `ports:` line
and decides which host interface the port is published on, which is what keeps Badge to your own
machine when it's `127.0.0.1`. The `ports:` line reads it and `PORT` straight from `.env` with no
fallback, so a missing `PORT` fails outright while a missing `BIND_ADDRESS` publishes on every
interface — keep both set. Widen it only behind a reverse proxy with auth; see
[Security](security.md#what-this-does-not-do).

Compose passes every variable in `.env` to the container, so a setting you add there does reach it
— and it *overrides* the image's own default. Every setting the container can use ships in the
example file, the optional ones commented out beside their defaults, so changing one is just
uncommenting it. Three are left out entirely — `HOST`, `OUTPUT_DIR` and `DATA_DIR` — because the
image already sets them to values the container needs (`0.0.0.0` so the published port works, and
the bind-mounted `/data/downloads` and `/data/state`); uncommenting them only makes sense when
running without Docker.

---

## Tuning the download path

`CDN_CONNECTIONS`, `LOOKAHEAD` and `BUFFER_BYTES` together decide how hard the
server pushes at Medal's CDN. The defaults come from measurement, not guesswork:

- **Connections (8).** Medal caps aggregate speed per client as well as per connection, so sockets
  past the cap buy nothing — 16 measured *slower* than a lone stream. The cap is also the hard
  ceiling on how many pieces of a clip can be in flight, so it bounds memory.
- **Lookahead (8).** Pieces fetched ahead of the browser. More hides more CDN latency but holds
  more memory in flight.
- **Buffer (48 MB).** The real memory bound. A browser that reads slowly slows the CDN down rather
  than making the server hold the whole clip.

Raising these is only worth trying on a link faster than Medal's own throttle. See
[Downloading](how-it-works.md#downloading).

All three ship commented out in `.env.example`, so a container keeps their defaults until you
uncomment one. To change one under Docker, uncomment it in `.env` — for example `CDN_CONNECTIONS=16` —
and restart the container.

---

## Server socket limits

Not configurable, but worth knowing when debugging a hung request:

| | |
| --- | --- |
| Headers timeout | 15 s |
| Request timeout | 120 s — time to *start* the body, reset on activity |
| Keep-alive timeout | 10 s |
| Max header size | 32 KB |
| Node server timeout | disabled (a clip download is a long-lived response) |
| Graceful shutdown | cancels any running save or scrape, waits up to 12 s for it to let go of its files, then exits |

The request timeout is *not* the whole download: Node's `serverTimeout` resets on activity, and a
multi-gigabyte clip is served by the streaming handlers, which keep the socket busy. So this only
bites a handler that hangs.

---

## Rate limiting

Badge has no login and no per-user identity, so the only thing between a runaway client and a server
that can't answer is a ceiling on how fast anyone may ask. The realistic case isn't an attacker — it's
the page's own poll loop: a tab that never notices its job ended, or a few dozen tabs each polling on a
timer.

One **token bucket per client address** answers for it. A client holds up to `RATE_LIMIT_BURST` tokens
and spends one per request; the bucket refills at `RATE_LIMIT_PER_SECOND`. A bucket refills
continuously rather than on a window, so the allowance is genuinely "N a second, smoothed" — and a page
that polls once a second never notices it's there. A client that spends its burst is answered `429` with
a `Retry-After` header.

| | |
| --- | --- |
| Default | 30 requests a second, with a burst of 200 |
| Keyed by | the socket address — **not** `X-Forwarded-For`, which a client could choose per request |
| Exempt | `GET /healthz`, so a healthcheck can't be throttled into restarting a healthy container |
| Scope | in memory, per process. A restart refills every bucket |
| Off | `RATE_LIMIT_PER_SECOND=0` (or `off`) |

Behind a reverse proxy every request shares the proxy's address, so the ceiling becomes a per-proxy one
rather than a per-client one. That's the honest trade-off, and it's the safe direction to be wrong in:
trusting a header here would let a client pick its own bucket, or spend someone else's.

Turn it off with `RATE_LIMIT_PER_SECOND=0` when a proxy in front of Badge is already doing this properly,
or when you're driving the server hard on purpose. The effective setting is reported at startup in the
`tunings` line, which is logged at `debug` — so raise `LOG_LEVEL` to see it.

---

## Debugging a clip that won't read

If a clip page can't be parsed, the server logs what the page looked like and saves it to
`last-failed-page.html` in `DEBUG_DIR`. It's deliberately kept outside `public/` so a dump
of a Medal page can never be served to a browser.

The default lives in the system temp dir so it works when the app directory is mounted read-only,
as it is in the [Docker setup](deployment.md).

`DEBUG_DIR` ships commented out in `.env.example`, so under Docker the default applies until you
uncomment it. If you do, keep it under `/tmp`: the container's root filesystem is read-only and only
`/tmp` (a `tmpfs`) and the bind-mounted output folder are writable, so a path outside them fails to
write — and fails quietly, since a dump is a debugging convenience rather than a request path.

---

## Logging

Everything the server prints goes through one formatter, shaped so `docker logs` reads as a table
and survives `grep`:

```
2026-12-10T00:22:01.318-08:00  info   badge   listening  port=21475  tz=America/Los_Angeles
2026-12-10T00:22:04.001-08:00  warn   http    refused    host=evil.test  reason=not in ALLOWED_HOSTS
```

One line per record — including stack traces, whose newlines are escaped — because a multi-line
record breaks `docker logs | grep`. Values with spaces or `=` in them are quoted, so a line can
still be split on spaces. Errors and warnings go to stderr; everything else to stdout.

Timestamps are the machine's local wall clock with its UTC offset (so they match `docker logs`'
own stamp and your watch), not UTC. The zone comes from `TZ`, which config.js also assigns back to
`process.env.TZ`.

| Level | What it adds |
| --- | --- |
| `quiet` | Nothing. |
| `error` | Failures that end a request or a job. |
| `warn` | Retries, refusals, and batches that finished with failures. |
| `info` | **Default.** Startup, the effective configuration, job progress, and every API request. |
| `debug` | Static file serving and per-clip detail. A lot of lines for a large batch. |

Startup always prints the configuration the process actually resolved — port, allowed hosts, output
directory, user id, timezone, log level, and whether the user agent is the default or a custom one.
That's the line to read first when a container misbehaves and you can't see its environment.

The scope column names the subsystem: `badge` (lifecycle), `http` (requests), `medal` (page
scraping), `cdn` (fetching and writing video), `batch`, `profile`.

Medal's CDN links carry a signature in the query string that authorises the download on its own, so
any URL reaching a log line has its query replaced with `<N params redacted>`. The path still
identifies the clip.

Under the Node test runner the default level is `quiet` instead of `info`, so expected warnings from
deliberate error paths don't bury real test output.

---

[← API reference](api.md) · [Deployment →](deployment.md)
