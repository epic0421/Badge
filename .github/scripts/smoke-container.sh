#!/usr/bin/env bash
# Starts the built image and asks it two questions: does /healthz answer, and does / answer.
#
# Called by the `smoke` job of .github/workflows/publish-image.yml after it has built and loaded
# badge:smoke into the runner's Docker. The test job proves the source passes its own suite; this
# proves the *artifact* runs — that the Dockerfile copied the right files, that the image's `node`
# user can write the folders it expects, and that both the probe and the page answer.
set -euo pipefail

# The folders the container writes into. The image's `node` user is uid 1000, and a GitHub
# Actions runner is uid 1001, so a plain `mkdir` leaves folders the container can't write —
# which is the real misconfiguration the startup preflight exists to report, but not
# something this job should fail on. 0777 on a throwaway folder on an ephemeral runner is
# the cheap way to make the folders belong to whoever the container turns out to be.
mkdir -p smoke-downloads smoke-state
chmod 0777 smoke-downloads smoke-state
# `-p` on loopback only, so the page is reachable from the runner (which is where the curl
# below runs) and from nothing else on the network.
docker run -d --name badge-smoke \
  -e PORT=21475 \
  -p 127.0.0.1:21475:21475 \
  -v "$PWD/smoke-downloads:/data/downloads" \
  -v "$PWD/smoke-state:/data/state" \
  badge:smoke

# The probe first, because it's the endpoint the container's own healthcheck asks and the one
# that answers without the Host gate. Poll rather than sleep a fixed amount: a container that
# takes two seconds to bind shouldn't fail, and one that never binds shouldn't hang the job.
for i in $(seq 1 30); do
  if [ "$(docker exec badge-smoke node -e \
    "fetch('http://127.0.0.1:21475/healthz').then(r=>console.log(r.status)).catch(()=>console.log(0))" \
    2>/dev/null)" = "200" ]; then probe=ok; break; fi
  sleep 1
done
if [ "${probe:-}" != "ok" ]; then
  echo "::error::GET /healthz never answered 200"
  docker logs badge-smoke
  exit 1
fi

# Then the page, from outside the container this time, so the published port and the Host
# gate are both on the path. `127.0.0.1` is an IP literal, which is always accepted.
page=$(curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:21475/)
if [ "$page" != "200" ]; then
  echo "::error::GET / answered $page, expected 200"
  docker logs badge-smoke
  exit 1
fi

# The startup line the operator actually reads, kept visible in the log so a broken
# configuration shows up here rather than only in someone's container.
docker logs badge-smoke

# And the folders it was given: the app should have made neither a complaint nor a mess.
if docker logs badge-smoke 2>&1 | grep -q "not writable\|could not be created\|is a file"; then
  echo "::error::the startup preflight reported a problem with the clip or state folder"
  exit 1
fi
test -d smoke-downloads
test -d smoke-state
