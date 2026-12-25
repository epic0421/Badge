# Configuration

Badge reads environment variables. Docker also requires `docker/.env`; copy `docker/.env.example` to
`docker/.env` before running Compose.

Omitting a variable selects its default. Leaving `PORT`, `HOST`, `ALLOWED_HOSTS`, or `TZ` explicitly
empty is a startup error. A blank `USER_AGENT` instead selects the default user agent.

| Variable | Default | Meaning |
| --- | --- | --- |
| `ALLOWED_HOSTS` | `localhost` | Comma-separated hostnames accepted in the `Host` header; localhost and IP literals are always accepted |
| `BUFFER_BYTES` | `50331648` (48 MB) | Maximum bytes of downloaded pieces buffered ahead of disk writes |
| `CDN_CONNECTIONS` | `8` | Maximum simultaneous CDN sockets |
| `DATA_DIR` | `<app>/data` | Persistent settings and guest-token storage; Docker uses `/data/state` |
| `DEBUG_DIR` | `<tmpdir>/badge-debug` | Directory for failed Medal page dumps |
| `FETCH_TIMEOUT_MS` | `20000` | Timeout for each Medal request attempt |
| `HOST` | `127.0.0.1` | Listen interface; Docker uses `0.0.0.0` |
| `LOG_LEVEL` | `info` | Logging level: `quiet`, `error`, `warn`, `info`, or `debug` |
| `LOOKAHEAD` | `8` | Number of byte-range pieces fetched ahead of the writer |
| `OUTPUT_DIR` | `<app>/downloads` | Download destination; Docker uses `/data/downloads` |
| `PORT` | `21475` | TCP port, from 1 through 65535 |
| `RATE_LIMIT_BURST` | `200` | Initial request burst allowed per client |
| `RATE_LIMIT_PER_SECOND` | `30` | Sustained requests per second; `0` or `off` disables limiting |
| `SAVE_CONCURRENCY` | `4` | Maximum clips written concurrently, still bounded by CDN sockets |
| `TZ` | Machine timezone | Timezone for server dates and batch folder stamps |
| `USER_AGENT` | Desktop Chrome | User agent sent to Medal |

`BIND_ADDRESS`, `PUID`, and `PGID` are Docker/Compose settings rather than application settings.
`BIND_ADDRESS` controls the published host interface; `PUID` and `PGID` adjust the container user.

## Download tuning

`CDN_CONNECTIONS`, `LOOKAHEAD`, and `BUFFER_BYTES` control CDN concurrency and memory use. The defaults
are intended to respect Medal's aggregate throttling; increasing them does not guarantee more speed.
`SAVE_CONCURRENCY` controls how many clips a batch writes at once, while `CDN_CONNECTIONS` remains the
hard socket ceiling.

## Rate limiting

The default limiter allows 30 requests per second with a burst of 200 per remote address. It returns
`429` with `Retry-After` when exhausted. Set `RATE_LIMIT_PER_SECOND=0` or `off` to disable it. The
health probe is exempt.
