<div align="center">
  <img src="public/assets/favicon.svg" alt="Badge logo" width="96" height="96" />
</div>

# Badge

Badge downloads [Medal.tv](https://medal.tv) clips as plain `.mp4` files. Paste clip or profile
links, select clips, and save them without watermarks.

It runs in [Docker](https://www.docker.com) with no runtime dependencies.

## Quick start

The prebuilt image is [`ghcr.io/epic0421/badge`](https://ghcr.io/epic0421/badge). Clone, configure,
and start:

```bash
git clone https://github.com/epic0421/Badge.git
cd Badge/docker
cp .env.example .env
mkdir -p downloads state
docker compose up
```

The `docker` folder contains the Compose files, `.env` template, and persistent `downloads` and
`state` folders. `.env` is required and ignored by Git; keep the example defaults unless you need a
different port, timezone, or host binding. `BIND_ADDRESS` controls host publication; `PORT` is used
for both sides of the mapping.

Open <http://localhost:21475>. To build the current source instead, run:

```bash
docker compose -f compose.build.yml up --build
```

See [Deployment](docs/deployment.md) for tags, ports, hostnames, and volume ownership.

Clips are written under `docker/downloads` in dated batch folders. The **Settings** drawer controls
filename parts, order, and date format; the server applies that template and preserves clip dates.

The queue, done list, and links-box draft are memory-only and clear on server restart. Filename
settings persist in `docker/state/settings.json`; Medal guest tokens persist in
`docker/state/badge-guest.json`.

The container is hardened and restarts automatically. Without Docker, run Node.js 26+ with
`node server.js`.

## What it's good at

- **Profiles and clips** — fetch whole profiles or individual links.
- **Large queues** — bounded memory use for long profiles and batches.
- **Queue and retry** — failed clips stay queued; saved clips can be queued again beside done rows.
- **Parallel downloads** — large clips use parallel byte ranges.
- **Restricted outbound access** — requests are limited to Medal and its CDN.

## Documentation

| Doc | What's in it |
| --- | --- |
| [Using Badge](docs/usage.md) | Adding clips, the queue, filtering, saving |
| [How it works](docs/how-it-works.md) | The story behind the scenes |
| [API reference](docs/api.md) | For talking to Badge programmatically |
| [Configuration](docs/configuration.md) | Settings and tuning |
| [Deployment](docs/deployment.md) | Running it with Docker, ports, and hostnames |
| [Security](docs/security.md) | What the server will and won't do |
| [Development](docs/development.md) | Working on Badge itself |

## Disclaimers

AI assistance was used in development; the output was reviewed and tested. This is an independent,
unofficial project, not affiliated with or endorsed by Medal or Medal.tv. "Medal" is a trademark of
its respective owner. Downloads are subject to Medal's terms and uploaders' rights; please respect
rate limits and copyright.
