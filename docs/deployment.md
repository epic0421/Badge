# Deployment

Docker is the primary deployment method. The image contains Node and the source; there are no runtime
dependencies to install.

## Images

Published images use `ghcr.io/epic0421/badge` (lowercase `badge`). Tags include:

- `latest`: the tip of `main`.
- `<short-sha>`: one commit on `main`.
- `<short-sha>-amd64` and `<short-sha>-arm64`: one architecture.
- Semantic version tags for releases.

The publish workflow retains the last ten `main` builds and prunes older image versions. Release tags
are retained. Pin a release or digest when you need an image to remain available.

## Run with Compose

```bash
cd docker
cp .env.example .env
mkdir -p downloads state
docker compose up -d
```

Use `docker/compose.build.yml` to build from the current checkout instead of pulling the published
image. `docker/compose.yml` runs the published image.

The Compose files bind-mount `docker/downloads` to `/data/downloads` and `docker/state` to
`/data/state`. Create those folders with ownership that allows the container user to write them.
Docker-created root-owned folders can cause save failures. `PUID` and `PGID` can adjust the container
user, and `BIND_ADDRESS` controls the published interface.

## State and shutdown

`settings.json` and `badge-guest.json` live in the state directory and survive restarts. The queue,
done list, and draft are memory-only. Downloaded clips live in the output directory.

On `SIGTERM` or `SIGINT`, Badge stops accepting new jobs, cancels running jobs, and waits for their
cleanup before closing the HTTP server. A bounded shutdown deadline prevents an unresponsive job from
holding the container indefinitely. `GET /healthz` provides the container liveness probe.
