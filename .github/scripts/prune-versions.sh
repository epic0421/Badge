#!/usr/bin/env bash
# Deletes every container package version older than the last KEEP pushes.
#
# Called by the `cleanup` job of .github/workflows/publish-image.yml. Inputs come from the
# environment:
#   OWNER  package owner, e.g. "epic0421"
#   PKG    package name, e.g. "badge"
#   KEEP   how many rolling pushes to keep (the job reads vars.PACKAGE_KEEP_PUSHES, default 10)
#   GAP    seconds apart that marks two versions as belonging to different pushes
#   DRY_RUN 1 prints the deletions without calling the delete endpoint (default 0)
#   GH_TOKEN a token with `packages: write`
#
# "Last KEEP pushes" is measured in pushes, not versions, because one push is several versions:
# the multi-arch index plus its linux/amd64 and linux/arm64 manifests. Deleting a platform manifest
# on its own would leave the index pointing at a missing layer, so whole pushes are kept or dropped
# together. Versions are grouped into pushes by their creation time — the versions of one push are
# written within a few seconds of each other, while consecutive pushes are minutes apart — so a
# GAP-second gap between two versions marks a new push. This is why the count is not simply "the
# newest KEEP*3 versions": a partial push would break the images we mean to keep.
#
# A push tagged as a release (a `v*` semver tag, not just `latest` and the short SHA) is kept
# however old it is. docs/deployment.md tells operators to pin a `v*` release tag, so pruning one
# after ten later main pushes would break a deployment that followed the docs. Only the rolling
# main builds — the ones carrying `latest` and a bare SHA — are subject to the KEEP window.
#
# Deleting a version garbage-collects manifest content that no other version entry references, so
# this only ever drops whole pushes: the index and the platform manifests it points at go together.
set -euo pipefail

# Validate before calling gh: a bad value must not become a silent no-op.
if ! [[ "${KEEP:-}" =~ ^[1-9][0-9]*$ ]]; then
  printf 'KEEP must be an integer of at least 1 (got "%s").\n' "${KEEP:-}" >&2
  exit 2
fi
DRY_RUN=${DRY_RUN:-0}
case "$DRY_RUN" in
  0|1) ;;
  *) printf 'DRY_RUN must be 0 or 1 (got "%s").\n' "$DRY_RUN" >&2; exit 2 ;;
esac

# Page through the version list into "created_at id tags" lines, where tags is the
# comma-joined tag list (empty for the untagged platform manifests).
versions=$(
  gh api --paginate "users/${OWNER}/packages/container/${PKG}/versions?per_page=100" \
    --jq '.[] | "\(.created_at) \(.id) \(.metadata.container.tags | join(","))"'
)
total=0
if [ -n "$versions" ]; then
  total=$(printf '%s\n' "$versions" | grep -c .)
fi
# Sort newest-first and group into pushes: a gap larger than GAP seconds to the previous
# (newer) version starts a new push. Each push is buffered as it is read; when the next
# push begins the buffered one is decided. A push is kept if it carries a release tag (any
# tag that is not a rolling one — i.e. a semver release), or if it is among the newest KEEP
# rolling pushes. Only rolling pushes count toward KEEP, so releases are kept on top of the
# KEEP window rather than eating into it.
lines=()
if [ -n "$versions" ]; then
  mapfile -t lines < <(printf '%s\n' "$versions" | sort -r)
fi
rolling=0; prev=""; cur_ids=(); cur_release=0; declare -a del=()
flush() {
  if [ "${#cur_ids[@]}" -eq 0 ]; then return; fi
  if [ "$cur_release" -eq 1 ]; then
    :  # a release push: always kept
  else
    rolling=$((rolling + 1))
    if [ "$rolling" -gt "$KEEP" ]; then del+=("${cur_ids[@]}"); fi
  fi
  cur_ids=(); cur_release=0
}
for line in "${lines[@]}"; do
  read -r ts id tags <<<"$line"
  epoch=$(date -d "$ts" +%s)
  if [ -n "$prev" ] && [ $((prev - epoch)) -gt "$GAP" ]; then flush; fi
  prev=$epoch
  cur_ids+=("$id")
  # A release tag is anything that isn't `latest` and isn't a bare 7-char hex SHA.
  IFS=',' read -ra tag_arr <<<"$tags"
  for t in "${tag_arr[@]}"; do
    [ -z "$t" ] && continue
    # Rolling tags: `latest`, a bare 7-hex SHA, or `<7-hex-sha>-<arch>` (the per-platform
    # tags). Anything else on a push (a semver like 1.2.3) makes it a release.
    if [ "$t" != "latest" ] && ! [[ "$t" =~ ^[0-9a-f]{7}(-(amd64|arm64))?$ ]]; then cur_release=1; fi
  done
done
flush
echo "versions: $total, rolling pushes: $rolling, keeping newest $KEEP + all releases, deleting: ${#del[@]}"
for id in "${del[@]}"; do
  if [ "$DRY_RUN" = 1 ]; then
    printf 'would delete %s\n' "$id"
  else
    gh api -X DELETE "users/${OWNER}/packages/container/${PKG}/versions/${id}" >/dev/null
  fi
done
if [ "$DRY_RUN" = 1 ]; then
  printf 'dry run: %s versions would be deleted\n' "${#del[@]}"
else
  echo "deleted ${#del[@]} versions"
fi
