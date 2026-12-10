# Configuration

All ten settings are optional — the app has a default for each. But `.env` itself is **required**
for Docker: `docker/compose.yml` declares it with `required: true`, so Compose stops with
`env file … not found` until you create it. It lives in the `docker` folder, beside the Compose files
that read it.

```bash
cd docker
cp .env.example .env
docker compose up
```

Leaving a value empty in `.env` is fine and is the normal case — empty means "use the app's
default". Only `PORT` must hold a real value, because it also decides which host port is published.

Running without Docker, `.env` plays no part; export the variables in the environment instead
(`PORT=8080 node server.js`).

The first three rows are the settings `.env.example` ships with, listed in the order it lists them.
The rest follow, grouped by what they affect.

| Variable | Default | In `.env.example` | Meaning |
| --- | --- | --- | --- |
| `PORT` | `21475` | ✅ | Port to listen on. |
| `ALLOWED_HOSTS` | *(empty)* | ✅ | Comma-separated hostnames accepted in the `Host` header. `localhost` and any IP literal are always accepted. Set this when you reach the server by a real hostname, or requests are refused as `bad host`. |
| `USER_AGENT` | desktop Chrome | ✅ | The `User-Agent` sent to Medal. |
| `OUTPUT_DIR` | `<app>/downloads` | ❌ | Where downloaded clips are written. Each batch is saved in a dated subfolder (named for the fetch time in the browser's timezone), and each clip is its own `.mp4` inside it. The Docker image sets this to `/data/downloads`, bind-mounted from `docker/downloads` on the host, so it needs no configuration there. |
| `DEBUG_DIR` | `<tmpdir>/badge-debug` | ❌ | Where a page that failed to parse is written. |
| `FETCH_TIMEOUT_MS` | `20000` | ❌ | How long Medal may take to answer before a request gives up. |
| `CDN_CONNECTIONS` | `8` | ❌ | Ceiling on simultaneous CDN sockets (also the number of clips that can download at once). |
| `LOOKAHEAD` | `8` | ❌ | How many byte-range pieces of one clip are fetched ahead of the browser. |
| `BUFFER_BYTES` | `50331648` (48 MB) | ❌ | Ceiling on pieces downloaded but not yet handed to the browser. |
| `SAVE_CONCURRENCY` | `4` | ❌ | How many clips `/download` writes to disk at once (still bounded by `CDN_CONNECTIONS`). |

Compose passes every variable in `.env` to the container, so a setting you add there does reach it
— and it *overrides* the image's own default. The remaining settings are measured defaults that
rarely want touching, so they stay out of the example file. To change one under Docker, add it to
`.env`.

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

None of them are in `.env.example`, so a container keeps their defaults. To change one under Docker,
add it to `.env` — for example `CDN_CONNECTIONS=16` — and restart the container.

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
| Graceful shutdown | drains in-flight downloads, force-exits 10 s after `SIGTERM` |

The request timeout is *not* the whole download: Node's `serverTimeout` resets on activity, and a
multi-gigabyte clip is served by the streaming handlers, which keep the socket busy. So this only
bites a handler that hangs.

---

## Debugging a clip that won't read

If a clip page can't be parsed, the server logs what the page looked like and saves it to
`last-failed-page.html` in `DEBUG_DIR`. It's deliberately kept outside `public/` so a dump
of a Medal page can never be served to a browser.

The default lives in the system temp dir so it works when the app directory is mounted read-only,
as it is in the [Docker setup](deployment.md).

`DEBUG_DIR` is not in `.env.example`, so under Docker the default applies unless you add it to
`.env`. If you do, keep it under `/tmp`: the container's root filesystem is read-only and only
`/tmp` (a `tmpfs`) and the bind-mounted output folder are writable, so a path outside them fails to
write — and fails quietly, since a dump is a debugging convenience rather than a request path.

---

[← API reference](api.md) · [Deployment →](deployment.md)
