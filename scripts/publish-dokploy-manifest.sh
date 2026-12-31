#!/usr/bin/env bash
# Publish only the generated, environment-independent manifest, never server values.
# The caller runs this after publishing *both* images from the trusted main commit.
set -euo pipefail
source_sha=${1:?source commit required}
manifest=${2:?rendered compose required}
ref=refs/heads/deploy/dokploy
[[ "$source_sha" =~ ^[0-9a-f]{40}$ ]]
[[ "$(git rev-parse HEAD)" == "$source_sha" ]]
[[ -s "$manifest" ]]

# A rerun of an old main commit must not roll production back.
main_tip=$(git ls-remote --refs origin refs/heads/main | cut -f1)
if [[ "$main_tip" != "$source_sha" ]]; then
  echo "Skipping obsolete release; main has advanced." >&2
  exit 0
fi

previous=$(git ls-remote --refs origin "$ref" | cut -f1)
parent=()
if [[ -n "$previous" ]]; then
  git fetch --no-tags origin "$ref"
  # A concurrent writer must not be overwritten.
  [[ "$(git rev-parse FETCH_HEAD)" == "$previous" ]]
  parent=(-p "$previous")
fi

blob=$(git hash-object -w "$manifest")
tree=$(printf '100644 blob %s\tcompose.yaml\n' "$blob" | git mktree)
if [[ -n "$previous" && "$(git rev-parse "$previous^{tree}")" == "$tree" ]]; then
  # Idempotent reruns may retry a failed webhook without another branch commit.
  printf '%s\n' "$previous"
  exit 0
fi

# Dokploy's GitHub App integration skips [skip ci]. The explicit webhook is
# separately gated by DEPLOY_ENABLED, with the generated branch as its ref.
commit=$(git -c user.name='github-actions[bot]' \
  -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
  commit-tree "$tree" ${parent[@]+"${parent[@]}"} -m "Deploy $source_sha [skip ci]")
git push origin "$commit:$ref"
printf '%s\n' "$commit"
