# Badge — zero-dependency Node app, so there's no `npm install` step.
# docker/Dockerfile.dockerignore decides what actually gets copied in.
FROM node:26-alpine

WORKDIR /app
COPY --chown=node:node . .

# Where saved clips are written. Set here rather than in `.env` so every run method gets it, and
# `.env` only holds what actually differs between installs. The Compose files bind-mount the
# repository's ./downloads folder here.
ENV OUTPUT_DIR=/data/downloads

# Run as the image's built-in unprivileged `node` user (uid/gid 1000).
USER node
EXPOSE 21475

# The app drains in-flight downloads on SIGTERM, so `docker stop` can send it directly.
STOPSIGNAL SIGTERM

# Baked into the image so every run method gets a healthcheck, `docker run` included, not just
# Compose. Uses Node's own fetch (no wget dependency) and hits "/" so it also proves static serving
# works; reads PORT so it stays correct if overridden.
# fetch has no timeout of its own, but --timeout below kills a request that hangs.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||21475)+'/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
