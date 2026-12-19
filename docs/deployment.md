# Deployment

Docker is the primary way to run Badge. The app has no runtime dependencies, so the image is just
Node plus the source.

There are two ways to get that image: pull one that's already built, or build it from this
repository. Pulling is quicker and runs no source of its own — you only take the Compose files from
the checkout, never the app code; building means you're running exactly the code in front of you.
Both produce the same thing, and everything below this section applies to either.

Everything Docker-related lives in the `docker` folder:

| File | What it's for |
| --- | --- |
| `docker/compose.yml` | runs the published image — the default, picked up by a bare `docker compose up` |
| `docker/compose.build.yml` | builds the same service from this repository's source |
| `docker/Dockerfile` | the image itself |
| `docker/Dockerfile.dockerignore` | what `COPY` may see; the name is what BuildKit looks for beside the Dockerfile |
| `docker/.env.example` | template for the required `docker/.env` |
| `docker/downloads/` | where saved clips land |
| `docker/state/` | where the server keeps its own files — today that's `settings.json`, the filename template (see [the state folder](#the-state-folder)) |

The two Compose files aren't two copies of the same config. `compose.build.yml` inherits everything
from `compose.yml` with `extends` and adds only a `build:` block and a local `image:` name, so the
hardening has one definition and can't drift between the two ways of running it.

One consequence of the folder: Compose resolves `env_file:` and `volumes:` relative to the Compose
file, not the repository root, and reads `.env` for `${PORT}` from that same folder. That's why `.env`
belongs in `docker/` and why the clips go to `docker/downloads`.

---

## Pulling the published image

A prebuilt image is published to the GitHub Container Registry for every release and every commit to
`main`, for both `linux/amd64` and `linux/arm64`:

```
ghcr.io/epic0421/badge
```

Note the lowercase `badge`. The repository is named `Badge`, but the registry requires image names to
be lowercase, so the two differ only in capitalisation.

Tags follow the usual convention:

| Tag | Points at |
| --- | --- |
| `1.2.3` | the `v1.2.3` release, exactly |
| `1.2`, `1` | the newest patch within that minor / major line |
| `latest` | the tip of `main` — never an older release |
| `7987cb2` | one commit on `main`, by its short SHA |
| `7987cb2-amd64`, `7987cb2-arm64` | that same commit's image for one architecture |

The bare tags above all point at the multi-arch index, which picks the right architecture when you
pull, so you only need the `-amd64` / `-arm64` ones to name a single architecture deliberately. They
are tagged onto the manifests the push already uploaded rather than uploaded again, so they add no
extra package versions — which also means GitHub's version list can lag a little before it shows
them. Pulling by one works immediately.

`latest` moves with `main`, so pin a version tag if you'd rather not be moved along by someone
else's idea of the current version. To hold an exact commit on `main`, pull it by its short SHA —
`ghcr.io/epic0421/badge:7987cb2` — which is the same thing as pinning the digest
(`ghcr.io/epic0421/badge@sha256:<digest>`), just readable.

One caveat on the short-SHA and digest pins: the publish workflow keeps only the last ten `main`
builds and deletes the rest, so a SHA or digest pulled from `main` stops resolving once ten later
pushes have landed. A `v*` release tag is never deleted, so it's the pin to use for anything you
want to last.

The image is public, so pulling it needs no `docker login` and no token — an anonymous
`docker pull` works:

```bash
docker pull ghcr.io/epic0421/badge
```

Then run it with Compose, which is where all the hardening described below already lives. You need
`docker/compose.yml` from the repository and a `docker/.env` beside it — the latter isn't checked in,
so create it from the template. You don't need the rest of the source, and nothing is built:

```bash
cd docker
cp .env.example .env
mkdir -p downloads state
docker compose up -d
```

A `git clone` already brought the two folders `compose.yml` bind-mounts, `downloads` and `state`, so
the `mkdir` above is a no-op in that case — keep it if you copied the Compose file out of the
repository rather than cloning it. It matters more than it looks either way: Compose will happily
create a missing folder for you, but it creates it as **root**, and the app runs as uid 1000 — so a
folder Compose made on your behalf can't be written by the app, and anything the server wants to save
there fails. Creating them your first time means they're owned by you, and the server says so in one
line at startup if they aren't. See [the filesystem section](#what-the-compose-file-locks-down) for
the whole story, and [the state folder](#the-state-folder) for what `state` holds.

`compose.yml` is the file that pulls, so a bare `docker compose up` finds it and needs no flags. To
run a release rather than the tip of `main`, change the `image:` tag in that file.

If you'd rather not use Compose at all, the plain `docker run` invocation in
[Without Compose](#without-compose-docker-build--docker-run) works unchanged once you swap the image
name — it has no build step to begin with.

---

## Upgrading

To move to a newer image, pull it and recreate the container:

```bash
cd docker
docker compose pull
docker compose up -d
```

`up -d` recreates the service only if the image changed, so this is safe to run any time. Your clips
(`docker/downloads`) and the server's own files (`docker/state`) live on the host and are untouched —
they're bind mounts, not part of the image.

Restarting or recreating the container does empty the queue, the done list and the links box's draft:
all three are held in the server's memory and nothing about them is written to disk. Your downloaded
files are unaffected, and so is `docker/state/settings.json` — the filename template survives the
restart. See [the state folder](#the-state-folder).

---

## Building it yourself

`docker/.env` is required — Compose refuses to start without it — so create it first, then name the
build file:

```bash
cd docker
cp .env.example .env
mkdir -p downloads state
docker compose -f compose.build.yml up --build
```

The file holds four live settings — `BIND_ADDRESS`, `PORT`, `ALLOWED_HOSTS` and `TZ` — and each ships
with a working value; the optional settings are there too, commented out beside their defaults. The
three the app reads must keep one: it refuses to start on a line that's present but blank, so to take
a default instead, delete the line. `BIND_ADDRESS` is read by Compose rather than the app, so the
app's rule doesn't apply to it — see its own section below.
Everything else, including where clips are written, already has a sensible default baked into the
image. See [Configuration](configuration.md) for what each of the sixteen settings does and how to
change one.

The `-f` is needed because Compose only auto-loads `compose.yml`, and that one pulls. Everything
besides the `build:` block is inherited from it, so the two run the same locked-down service.

Then open <http://localhost:21475>. Downloaded clips land in the `downloads` folder inside `docker`.
To run on another port, change `PORT` in `.env` — both the container's listen port and the published
host port follow it.

Change it in the file rather than in your shell. Compose prefers the shell when it substitutes
`${PORT}` into the `ports:` line, but reads `.env` itself for the container, so
`PORT=8080 docker compose up` would publish 8080 while the app kept listening on the port in `.env`.
An unset or empty `PORT` fails outright with `no port specified`, so the mistake surfaces as an error
rather than as a broken mapping.

`BIND_ADDRESS` names the host interface the port is published on, and the server has no
authentication, so that one value decides whether only your own machine can reach Badge or the whole
LAN can. `.env.example` ships it as `127.0.0.1`.

Neither it nor `PORT` has a fallback in the `ports:` line, so both must be set. A missing `PORT`
fails outright with `no port specified`, but a missing `BIND_ADDRESS` publishes on every interface —
open to the network — so keep it set. Check `docker compose config` if you're unsure which interface
you're on.

To reach Badge from the rest of your LAN, set the value in `.env` and put a reverse proxy with auth
in front of it:

```dotenv
BIND_ADDRESS=0.0.0.0
```

See [Security](security.md#what-this-does-not-do) for what that means in practice.

Compose is preferred over a bare `docker run` because all of the hardening below is already in the
file, where the equivalent `docker run` needs a long flag list to be typed correctly.

---

## What the Compose file locks down

| | |
| --- | --- |
| Filesystem | read-only root, `tmpfs` at `/tmp` (64 MB), and bind mounts at `/data/downloads` (saved clips) and `/data/state` (the server's own files) |
| Privileges | runs as the image's `node` user (UID/GID `1000:1000` by default, renumberable at build time), all capabilities dropped, `no-new-privileges` |
| Limits | 1 GB memory |
| Network | the app listens on `0.0.0.0` *inside* the container, and the published port is bound to whatever `BIND_ADDRESS` says — `127.0.0.1` in `.env.example`, so only your own machine can reach it |
| Lifecycle | `init: true`, `STOPSIGNAL SIGTERM`, 15 s stop grace period |
| Observability | healthcheck, and a bounded `json-file` log (5 MB × 3) |

The app writes to `/tmp` (a page that failed to parse, and nothing else), to `/data/state` (the
filename template and the Medal guest-token cache), and to `/data/downloads` (the downloaded clips).
Both `/data` folders are bind-mounted from
`docker/downloads` and `docker/state` on the host, so your clips survive the container
and you can open the clips directly. Both folders ship with the repository (each holds a `.gitkeep`
and nothing else), which is deliberate: their *contents* are runtime data, but if the folder itself is
missing, Compose creates it as **root**, and the app runs as uid 1000 — so a folder Compose made for
you can't be written by the app, and anything the server wants to save there fails. A `git clone`
therefore needs no setup; a hand-copied Compose file does (`mkdir -p downloads state`). Either way the
host folders have to be writable by the uid the container runs as — 1000 unless you built the image
with different ids, see [Running as your own user](#running-as-your-own-user) — and the server checks
both at startup and logs one plain sentence if it can't write to one. If you've already hit that,
`sudo chown 1000:1000 docker/downloads docker/state` fixes both. The
memory cap bounds how big a *single* clip can be, not the size of the whole save — each clip streams to
disk in bounded pieces.

Shutdown is coordinated across three places. The server installs a `SIGTERM` handler that refuses
new connections, then cancels any save or profile scrape still running and waits for those to let go
of their files, then force-exits 12 s later if anything is still unwinding. The jobs are cancelled
rather than allowed to finish because a clip that is mid-write can't complete inside the grace
period anyway, and a half-written file renamed into place is worse than one never started — clips
already saved stay on disk. `STOPSIGNAL SIGTERM` in the `Dockerfile` makes `docker stop` send exactly
that signal, and `init: true` puts a real init at PID 1 to forward it. The 15 s `stop_grace_period`
gives Docker a little more than the app's own 12 s, so a draining download is `SIGKILL`ed only as a
last resort — not on the same tick the app itself gives up.

The healthcheck lives in **both** places, on purpose, and both ask the same question. The image
declares one (`HEALTHCHECK` in the `Dockerfile`) so a plain `docker run` gets a healthcheck too; the
Compose file declares its own, which overrides it.

Both probe `/healthz`, the one endpoint answered without the `Host` allow-list or the cross-site gate.
That's what makes it the right target for a deployment where `ALLOWED_HOSTS` and `PORT` are set from
`.env`: a probe aimed at `/` only answers once the `Host` check passes, so naming a real hostname there
can make a *healthy* container report itself unhealthy and get restarted forever. `/healthz` can't be
broken by either setting, so the container's health means exactly "the process is serving" — under
Compose and under a bare `docker run` alike.

Both use Node's own `fetch` instead of `wget`, so they depend on the runtime and not on whatever shell
tools the base image ships, and both read `PORT` so they stay correct when it's overridden.

---

## The state folder

`docker/state` (mounted in the container as `/data/state`, and `DATA_DIR` outside Docker) is where the
server keeps its own files, kept apart from `docker/downloads` so clearing one doesn't touch the other.

It holds two files:

- **`settings.json`** — the filename template the Settings drawer edits (the part order, which parts
  are on, and the date format). It's the one *preference* the server writes to disk, because it's
  something someone set deliberately and would have to work out again from scratch — unlike the clip
  queue, the "Done this session" list and the links box's draft, which are all held in memory and
  emptied by a restart. A restart may empty the queue; it shouldn't quietly change what your files are
  called. See [How it works](how-it-works.md#the-filename-template).
- **`badge-guest.json`** — the pool of Medal guest tokens, written `0600` because they're live API
  keys. Medal's guest tokens never expire, so reusing them after a restart is what keeps a back-to-back
  scrape off the sign-up endpoint, which is the part that rate limits. It's here rather than in the
  temp dir because the container's `/tmp` is wiped on stop, and because `/tmp` is world-readable.
  Deleting the file costs nothing but a fresh sign-up.

The file is written atomically (a temp file, then a rename), so a crash mid-write can't leave a
half-written one. If the server ever finds a `settings.json` it can't read, it moves it aside to a
`settings.json.corrupt-*` sibling — keeping the newest three — and starts from the defaults rather than
overwriting data it couldn't read.

`mkdir -p downloads state` is still worth running before the first `up` so the folder is yours rather
than root's: Compose will create a missing folder, but as root on Linux, and then the server can't write
`settings.json` into it.

---

## Running as your own user

The container writes clips into a folder on your machine, so it matters who owns those files. By
default the image runs as `node`, uid and gid `1000` — which is your uid on most single-user Linux
boxes, but not all, and a mismatch means the save fails with permission errors you can't read from
inside the container.

`PUID` and `PGID` fix that, and they are **build** arguments, not environment variables:

```bash
cd docker
PUID=$(id -u) PGID=$(id -g) docker compose -f compose.build.yml up -d --build
```

`compose.build.yml` forwards both into the build, where the Dockerfile renumbers the `node` user in
`/etc/passwd` and `/etc/group`. The image's `USER node` line then resolves to your ids, the app files
are copied owned by them, and nothing at run time has to be overridden — so a plain `docker run` of
that image gets it too. That's why there's no `user:` line in the Compose files: it would apply to
the pulled image as well, where the ids baked into it are the ones that matter.

Two consequences worth knowing:

- **They only apply to an image you build.** The published image is built once by CI at `1000:1000`,
  so `docker compose up` (which pulls) ignores them. If you pull and the folder ends up owned by
  someone else, fix the folder instead: `sudo chown -R "$(id -u):$(id -g)" downloads`, or
  `sudo setfacl -R -m u:1000:rwx downloads` to leave the owner alone.
- **They're build-time, so changing one means rebuilding.** Editing `PUID` in `.env` and running
  `docker compose up -d` reuses the existing image and changes nothing.

The startup log prints the uid and gid the process actually has, so `docker logs badge` confirms
which identity the image came up with.

---

## Reaching it by hostname

The server refuses unknown `Host` headers as a DNS-rebinding defence (see
[Security](security.md)). `localhost` and any IP literal are always accepted, so a local run needs
no configuration. To reach the container by a real name, set it in `.env`:

```ini
ALLOWED_HOSTS=medal.lan
```

Behind a reverse proxy, list the name the browser used, not the address the proxy connects to. Caddy
and nginx forward the original `Host` header by default, so a request for `https://medal.lan` arrives
at Badge reading `Host: medal.lan` and is refused with `400 bad host` unless that exact name is
listed. The proxy's own upstream address (`127.0.0.1:21475`, say) is irrelevant here — it never
appears in the header.

No edit to `compose.yml` is needed: every variable in `.env` is passed to the container, so any
setting can be changed there. Restart afterwards, since Compose reads `.env` when the container is
created:

```bash
docker compose up -d
```

---

## Without Compose: `docker build` / `docker run`

From the repository root, point the build at the Dockerfile in `docker/`:

```bash
docker build -f docker/Dockerfile -t badge .
# ...or build it as your own user:
docker build -f docker/Dockerfile --build-arg PUID=$(id -u) --build-arg PGID=$(id -g) -t badge .
docker run --rm -p 127.0.0.1:21475:21475 \
  -v "$PWD/docker/downloads:/data/downloads" \
  --read-only --tmpfs /tmp:rw,noexec,nosuid --cap-drop ALL \
  --security-opt no-new-privileges:true \
  --memory 1g --init --stop-timeout 15 \
  badge
```

The `-f` matters as much as the context: the build context is the repository root, so the app's
source is what gets copied, while the Dockerfile (and its `docker/Dockerfile.dockerignore`) is found
in `docker/`.

The `-v …:/data/downloads` mount is where clips are written; the image already points `OUTPUT_DIR`
there, so no `-e` is needed. Without the mount there is no `/data` at all, and every clip in a save
fails to write. Make sure the host folder is writable by the container's uid — 1000, unless you passed
`--build-arg PUID`/`PGID` above.

Settings are passed with `-e`, one flag per variable: `-e ALLOWED_HOSTS=medal.lan`. Unlike Compose,
`docker run` has no `.env` to read unless you add `--env-file docker/.env`.

`PORT` is the exception worth remembering: it has to match the `-p` mapping, so moving it means
changing both. Setting only `-e PORT` leaves the published host port pointing at a port nothing
listens on, and the healthcheck won't catch it — it reads `PORT` and probes the new port from inside.

`--init` is the flag that's easy to forget: without it `node` is PID 1, which reaps nothing that
exits. `docker stop` still works, since the app installs its own `SIGTERM` handler, but an init is
the safer default.

---

## Running without Docker

Badge is plain Node with no dependencies, so it runs directly if you'd rather not use a container.
Requires Node.js 26 or newer, and there is no install step:

```bash
node server.js          # or: npm start
```

To use another port: `PORT=8080 node server.js`.

It binds `127.0.0.1`, so nothing else on your network can reach it. `HOST=0.0.0.0 node server.js`
widens that — the app has no login, so the startup log says so out loud when you do.

What you give up is the container's isolation. The [request restrictions](security.md) — the CDN
allow-list, the redirect policing, the static-path confinement and the `Host` allow-list — are
enforced by the app itself and apply either way. What's lost is the read-only filesystem, the
dropped Linux capabilities, the `no-new-privileges` bit, and the memory ceiling. On a machine you
control that's usually fine; anything reachable from a network is a reason to use the container.

---

[← Configuration](configuration.md) · [Security →](security.md)
