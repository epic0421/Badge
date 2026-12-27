# Deployment

Docker is the primary deployment method. The image contains Node 26 and the source; there are no
runtime dependencies to install.

## Images and tags

Published images use `ghcr.io/epic0421/badge` (lowercase `badge`). The workflow publishes multi-arch
images and these tags:

- `latest`: the tip of `main`.
- `<short-sha>`: one commit on `main`.
- `<short-sha>-amd64` and `<short-sha>-arm64`: one architecture.
- Semantic version tags for releases.

By default, the cleanup job keeps the newest ten rolling `main` pushes and retains release tags separately. The
per-architecture tags are re-tagged in place rather than uploaded as new package versions. GitHub's
package listing can lag behind a raw tag write, but pulling by the tag works immediately. Pin a release
or digest when you need an image to remain available.

The cleanup script requires `KEEP` to be an integer of at least 1; an invalid value stops before any
delete request. Set `DRY_RUN=1` to print the planned deletions without calling the delete endpoint.

## Run with Compose

From the `docker` directory:

```bash
cp .env.example .env
mkdir -p downloads state
docker compose up -d
```

`docker/compose.yml` runs the published image. To build from the current checkout instead, run this
from the repository root:

```bash
docker compose -f docker/compose.build.yml up --build
```

The local `.env` is ignored by Git; use `.env.example` as the template and do not commit local
credentials. `BIND_ADDRESS` controls only the host-side publish address; `PORT` is used for both the
container listener and host port. Set `PORT` in `.env`, not only on the `docker compose` command line,
so the two sides cannot diverge. A missing `BIND_ADDRESS` publishes on every interface, while a
missing `PORT` fails. Keep `BIND_ADDRESS=127.0.0.1` unless you deliberately expose the service through
an authenticating proxy.

## Volumes, identity, and hardening

The Compose files mount:

- `docker/downloads` at `/data/downloads` for clips.
- `docker/state` at `/data/state` for `settings.json` and `badge-guest.json`.

Create those folders with ownership that lets the container user write them. Docker-created
root-owned folders can cause `EACCES` save failures. The published image uses uid/gid 1000 by default.
For a source build, set `PUID` and `PGID` in `docker/.env` and align the host mount ownership; changing
either requires a rebuild, not just a restart.

The image sets `HOST=0.0.0.0`, `OUTPUT_DIR=/data/downloads`, and `DATA_DIR=/data/state`. The Compose
service also uses a read-only root filesystem, a 64 MB `/tmp` tmpfs, dropped capabilities,
`no-new-privileges`, a 1 GB memory limit, bounded JSON-file logging, and a 15-second stop grace period.
`DEBUG_DIR` must remain under `/tmp`, because the rest of the root filesystem is read-only.

## Health checks and shutdown

Both the Dockerfile and Compose health check call `/healthz` with Node's `fetch`, using a 30-second
interval, 5-second timeout, 10-second start period, and three retries. The probe respects `PORT` and
avoids the host and origin gates that could make a healthy container look unhealthy. This is an HTTP
liveness check only; it does not verify Medal/CDN connectivity or volume writability.

On `SIGTERM` or `SIGINT`, Badge closes the HTTP listener first, then cancels running jobs and waits for
cleanup before exiting. During that window new connections are refused, so a page polling while jobs
unwind can see a connection error rather than the 503 stopping response; this is expected. The
application has a 12-second shutdown deadline; Compose allows 15 seconds before sending `SIGKILL`. The
queue, done list, and draft are memory-only, while settings, guest tokens, and downloaded clips persist
in their respective folders.
