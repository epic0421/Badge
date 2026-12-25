# Zero-dependency Node app; docker/Dockerfile.dockerignore controls the build context.
FROM node:26-alpine

# Bake the container identity at build time; defaults match the base image.
ARG PUID=1000
ARG PGID=1000
RUN set -eux; \
    case "${PUID}:${PGID}" in *[!0-9:]*|:*|*:) echo "PUID and PGID must be plain numbers (got ${PUID}:${PGID})" >&2; exit 1 ;; esac; \
    awk -F: -v OFS=: -v uid="$PUID" -v gid="$PGID" '$1=="node" { $3=uid; $4=gid } { print }' /etc/passwd > /tmp/passwd && mv /tmp/passwd /etc/passwd; \
    awk -F: -v OFS=: -v gid="$PGID" '$1=="node" { $3=gid } { print }' /etc/group > /tmp/group && mv /tmp/group /etc/group; \
    chown -R "$PUID:$PGID" /home/node

WORKDIR /app
COPY --chown=node:node . .

# Container defaults; Compose supplies the writable mounts.
ENV HOST=0.0.0.0
ENV OUTPUT_DIR=/data/downloads
ENV DATA_DIR=/data/state

# Run unprivileged (uid/gid 1000 by default).
USER node
EXPOSE 21475

# Cancel and clean up jobs on SIGTERM.
STOPSIGNAL SIGTERM

# Liveness probe; reads PORT and uses /healthz.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||21475)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
