# Configuration

Badge reads environment variables. Docker also requires `docker/.env`; copy `docker/.env.example` to
`docker/.env` before running Compose. The local `.env` is ignored by Git, so keep credentials and
machine-specific values out of commits.

For application settings, omitting a variable selects its default. Optional settings also select
their default when explicitly blank, including whitespace-only values; `USER_AGENT` follows that same
rule. Compose separately interpolates `BIND_ADDRESS` and `PORT`: a missing `PORT` fails, while a
missing `BIND_ADDRESS` publishes on every interface. Leaving `PORT`, `HOST`, `ALLOWED_HOSTS`, or `TZ`
explicitly empty is a startup error.

| Variable | Default | Meaning |
| --- | --- | --- |
| `ALLOWED_HOSTS` | `localhost` | Comma-separated hostnames accepted in the `Host` header; localhost and IP literals are always accepted |
| `BUFFER_BYTES` | `50331648` (48 MB) | Process-wide bytes reserved for in-flight and buffered CDN range pieces |
| `CDN_CONNECTIONS` | `8` | Maximum simultaneous CDN sockets |
| `DATA_DIR` | `<app>/data` | Persistent settings and guest-token storage; Docker uses `/data/state` |
| `DEBUG_DIR` | `<tmpdir>/badge-debug` | Directory for failed Medal page dumps; must be outside the app tree |
| `FETCH_TIMEOUT_MS` | `20000` | Timeout for each Medal request attempt |
| `HOST` | `127.0.0.1` | Listen interface; Docker uses `0.0.0.0` |
| `LOG_LEVEL` | `info` | Logging level: `quiet`, `error`, `warn`, `info`, or `debug` |
| `LOOKAHEAD` | `8` | Number of byte-range pieces fetched ahead of the writer |
| `OUTPUT_DIR` | `<app>/downloads` | Download destination; Docker uses `/data/downloads` |
| `PORT` | `21475` | TCP port, from 1 through 65535 |
| `RATE_LIMIT_BURST` | `200` | Initial request burst allowed per client |
| `RATE_LIMIT_PER_SECOND` | `30` | Sustained requests per second; `0`, `off`, or `disabled` disables limiting |
| `SAVE_CONCURRENCY` | `4` | Maximum clips written concurrently, still bounded by CDN sockets |
| `TZ` | Machine timezone | Timezone for server dates, filename previews, and batch folder stamps |
| `USER_AGENT` | Desktop Chrome | User agent sent to Medal |

## Parsing and validation

`DEBUG_DIR` must resolve outside the application tree, including through symlinks. Failed Medal page
dumps are written with owner-only permissions so signed URLs and page metadata are not exposed to
other local users.

- `PORT` must be an integer from 1 through 65535. `LOOKAHEAD`, `CDN_CONNECTIONS`, and
  `SAVE_CONCURRENCY` must be integers from 1 through 64; `BUFFER_BYTES` must be an integer from 1 MiB
  through `Number.MAX_SAFE_INTEGER`. Invalid values for these settings are startup errors, not
  silently clamped.
- `FETCH_TIMEOUT_MS` must be a whole number from 1 through 4,294,967,295 ms. `FETCH_TIMEOUT_MS` and
  `RATE_LIMIT_BURST` fall back to their defaults when unset, blank, nonnumeric, or nonpositive;
  `RATE_LIMIT_BURST` must be a whole number of at least one;
  `RATE_LIMIT_PER_SECOND` accepts `0`, `off`, or `disabled` to disable limiting; other invalid values
  also fall back to the default.
- A nonempty `TZ` is checked with `Intl`. An unrecognized name logs a warning and falls back to the
  default timezone, with `UTC` as the final fallback. Explicitly empty `PORT`, `HOST`, `ALLOWED_HOSTS`,
  or `TZ` values are startup errors; a blank or whitespace-only `USER_AGENT` selects the default user
  agent, matching the other optional settings.

## Docker defaults

The image sets `HOST=0.0.0.0`, `OUTPUT_DIR=/data/downloads`, and `DATA_DIR=/data/state`. Compose maps
`BIND_ADDRESS` and `PORT` to the published port; a missing `BIND_ADDRESS` publishes on every interface,
while a missing `PORT` fails. `PUID` and `PGID` are build-time arguments that renumber the container's
`node` user, so changing them requires a rebuild. The example timezone is `America/Los_Angeles`; if it
is omitted, the container uses its own zone, normally UTC. `DEBUG_DIR` must remain under `/tmp` because
the root filesystem is read-only.

## Download tuning

`CDN_CONNECTIONS`, `LOOKAHEAD`, and `BUFFER_BYTES` control CDN concurrency and memory use. The defaults
are intended to respect Medal's aggregate throttling; increasing them does not guarantee more speed.
`BUFFER_BYTES` is shared by all downloads in the process: each range reserves its bytes before the
request starts and keeps the reservation until the writer finishes with those bytes. `SAVE_CONCURRENCY`
controls how many clips a batch writes at once, while `CDN_CONNECTIONS` remains the hard socket ceiling.
Temporary `.badge-*.part` files are ignored by Git, including when `OUTPUT_DIR` is customized.

## Rate limiting

The default limiter allows 30 requests per second with a burst of 200 per remote address. It returns
`429` with `Retry-After` when exhausted. Set `RATE_LIMIT_PER_SECOND=0`, `off`, or `disabled` to
disable it. The exact `GET /healthz` probe is exempt. A reverse proxy can make clients share one
bucket because limiting is keyed by the socket address.
