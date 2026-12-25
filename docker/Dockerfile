# Badge — zero-dependency Node app, so there's no `npm install` step.
# docker/Dockerfile.dockerignore decides what actually gets copied in.
FROM node:26-alpine

# The uid and group id the container runs as, baked in at build time.
#
# The app can't renumber itself — the Compose files drop every capability, `SETUID` included — and
# a Compose `user:` line would override the image for every run method, including a plain
# `docker run`. Renumbering the base image's `node` user here means the image itself carries the
# identity: `USER node` below resolves to these numbers, and the `COPY --chown=node:node` that
# follows files owned by them, so nothing needs overriding at run time.
#
# Both default to 1000, which is what the base image already uses, so an ordinary build is
# unchanged. Pass `--build-arg PUID=$(id -u) --build-arg PGID=$(id -g)` (or set them in `docker/.env`
# and build with `compose.build.yml`, which forwards them) to match your own account.
#
# Alpine's busybox has no `usermod`/`groupmod`, so the two lines are rewritten in place. Only the
# uid/gid fields change; the name, home and shell stay as the base image set them.
ARG PUID=1000
ARG PGID=1000
RUN set -eux; \
    # A non-numeric id would otherwise produce a `node` user with an empty uid field, which makes
    # every later lookup fail in a way that looks like a broken image rather than a typo.
    case "${PUID}:${PGID}" in *[!0-9:]*|:*|*:) echo "PUID and PGID must be plain numbers (got ${PUID}:${PGID})" >&2; exit 1 ;; esac; \
    awk -F: -v OFS=: -v uid="$PUID" -v gid="$PGID" '$1=="node" { $3=uid; $4=gid } { print }' /etc/passwd > /tmp/passwd && mv /tmp/passwd /etc/passwd; \
    awk -F: -v OFS=: -v gid="$PGID" '$1=="node" { $3=gid } { print }' /etc/group > /tmp/group && mv /tmp/group /etc/group; \
    # /home/node belongs to the base image's old 1000; the app files don't exist yet, so the COPY
    # below picks up the new ids on its own.
    chown -R "$PUID:$PGID" /home/node

WORKDIR /app
COPY --chown=node:node . .

# Listen on every interface inside the container. Outside Docker the app binds 127.0.0.1, because it
# has no login and the machine boundary is all that protects it; here the container's own network
# namespace is the boundary, and which host interface the port reaches is Compose's `BIND_ADDRESS`.
# Without this, publishing on 0.0.0.0 would still leave nothing to reach.
ENV HOST=0.0.0.0

# Where saved clips are written. Set here rather than in `.env` so every run method gets it, and
# `.env` only holds what actually differs between installs. The Compose files bind-mount the
# repository's ./downloads folder here.
ENV OUTPUT_DIR=/data/downloads

# Where the server keeps its own files — `settings.json` for the filename template and
# `badge-guest.json` for the Medal guest-token pool. The clip queue is *not* there; it's held in
# memory, and a restart empties it (see src/queue/store.js).
# Separate from OUTPUT_DIR so clearing your clips doesn't change what new ones are called, or vice
# versa. The root is read-only, so the Compose files bind-mount ./state here; it must be writable by
# the same uid as OUTPUT_DIR.
ENV DATA_DIR=/data/state

# Run as the image's built-in unprivileged `node` user (uid/gid 1000).
USER node
EXPOSE 21475

# The app cancels and cleans up in-flight jobs on SIGTERM, so `docker stop` can send it directly.
STOPSIGNAL SIGTERM

# Baked into the image so every run method gets a healthcheck, `docker run` included, not just
# Compose. Uses Node's own fetch (no wget dependency) and reads PORT so it stays correct if overridden.
# It asks `/healthz`, not `/`: `/healthz` is the only endpoint that answers without the Host allow-list
# or the cross-site gate, so an install that sets `ALLOWED_HOSTS` to a real hostname can't make a
# *healthy* container report itself unhealthy and get restarted forever. `GET /` is behind that gate, so
# probing it would break exactly those installs. `docker/compose.yml` repeats this same probe.
# fetch has no timeout of its own, but --timeout below kills a request that hangs.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||21475)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
