#!/usr/bin/env bash
# Tags each platform manifest with `<short-sha>-<arch>` by re-pushing identical manifest bytes.
# Inputs: GHCR_TOKEN (packages: write), REPO, and INDEX_DIGEST. Re-tagging creates no new package
# version; registry version lists may lag behind raw tag writes, although pulling by tag works immediately.
set -euo pipefail

# github.repository is "epic0421/Badge" with a capital B; ghcr.io rejects uppercase in image
# names, so lowercase it here (metadata-action does the same for the tags it generates).
repo_path="ghcr.io/${REPO}"
repo_path="${repo_path#ghcr.io/}"
repo_path="${repo_path,,}"
short="${GITHUB_SHA::7}"

manifest=$(mktemp)
trap 'rm -f "$manifest"' EXIT

# A pull+push token for this repository. ghcr's token endpoint takes the workflow token as
# the basic-auth password with any username.
token=$(curl -s -u "unused:${GHCR_TOKEN}" \
  "https://ghcr.io/token?scope=repository:${repo_path}:pull,push&service=ghcr.io" \
  | jq -r .token)

# The index build-push-action just pushed, as raw JSON, looked up by the digest it reported.
idx=$(curl -s -H "Authorization: Bearer ${token}" \
  -H "Accept: application/vnd.oci.image.index.v1+json,application/vnd.docker.distribution.manifest.list.v2+json" \
  "https://ghcr.io/v2/${repo_path}/manifests/${INDEX_DIGEST}")

for arch in amd64 arm64; do
  digest=$(printf '%s' "$idx" | jq -r --arg arch "$arch" \
    '(.manifests[]? | select(.platform.os == "linux" and .platform.architecture == $arch) | .digest) // empty')
  if [ -z "$digest" ]; then
    echo "::error::no linux/${arch} in the pushed index"
    exit 1
  fi
  # Fetch the platform manifest verbatim plus its media type, then PUT the same bytes back
  # under `<sha>-<arch>`. Same bytes means same digest, so the tag lands on the existing
  # manifest and no new version is created. `-w '%{content_type}'` reports the media type the
  # registry answered with, so it can be echoed back on the PUT without dumping the headers.
  ct=$(curl -s -o "$manifest" -w '%{content_type}' \
    -H "Authorization: Bearer ${token}" \
    -H "Accept: application/vnd.oci.image.manifest.v1+json,application/vnd.docker.distribution.manifest.v2+json" \
    "https://ghcr.io/v2/${repo_path}/manifests/${digest}")
  code=$(curl -s -o /dev/null -w '%{http_code}' -X PUT \
    -H "Authorization: Bearer ${token}" -H "Content-Type: ${ct}" \
    --data-binary @"$manifest" \
    "https://ghcr.io/v2/${repo_path}/manifests/${short}-${arch}")
  echo "tagged ${short}-${arch} -> ${digest} (HTTP ${code})"
  if [ "$code" != "201" ] && [ "$code" != "200" ]; then
    echo "::error::failed to tag ${short}-${arch} (HTTP ${code})"
    exit 1
  fi
done
