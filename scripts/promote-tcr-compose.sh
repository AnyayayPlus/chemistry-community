#!/usr/bin/env bash
# Only the GitHub runner accesses GitHub. Dokploy pulls the paired TCR tags.
set -euo pipefail
[[ "$IMAGE" =~ ^[a-z0-9.-]+/[a-z0-9][a-z0-9._-]*/[a-z0-9][a-z0-9._-]*$ ]]
[[ "$DIGEST" =~ ^sha256:[0-9a-f]{64}$ && "$PROXY_DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]]
[[ "$GITHUB_SHA" =~ ^[0-9a-f]{40}$ ]]
[[ "$(git ls-remote --refs origin refs/heads/main | cut -f1)" == "$GITHUB_SHA" ]]
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
check() {
  skopeo inspect --raw "docker://$1" > "$work/manifest"
  [[ "sha256:$(sha256sum "$work/manifest" | cut -d' ' -f1)" == "$2" ]]
}
copy_exact() {
  skopeo copy --preserve-digests --digestfile "$work/digest" "docker://$IMAGE@$2" "docker://$IMAGE:$1" > "$work/copy" 2>&1 || { echo "TCR promotion unconfirmed; inspect both tags before deployment." >&2; return 1; }
  [[ "$(cat "$work/digest")" == "$2" ]]
  check "$IMAGE:$1" "$2"
}
# Fail before moving either tag unless both immutable candidates match.
check "$IMAGE:sha-$GITHUB_SHA" "$DIGEST"
check "$IMAGE:proxy-sha-$GITHUB_SHA" "$PROXY_DIGEST"
copy_exact production "$DIGEST"
copy_exact proxy-production "$PROXY_DIGEST"
# Never invoke the webhook until both tags read back as the same release.
check "$IMAGE:production" "$DIGEST"
check "$IMAGE:proxy-production" "$PROXY_DIGEST"
printf 'Production pair verified: %s %s\n' "$DIGEST" "$PROXY_DIGEST"
