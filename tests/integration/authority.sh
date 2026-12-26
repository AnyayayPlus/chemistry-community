#!/bin/sh
# Copy only source, fixtures and installed dependencies. No env files, credentials,
# existing data, build caches or center worktree writes.
set -eu
umask 077
app=$(cd "$(dirname "$0")/../.." && pwd)
center=${1:-"$app/../seer-authority"}
work=$(mktemp -d "${TMPDIR:-/tmp}/cc-authority.XXXXXXXX")
trap 'rm -r "$work"' EXIT
mkdir -p "$work/src" "$work/tests/support" "$work/ops/lab"
cp "$center/ops/gateway.mjs" "$work/ops/"
cp "$center/ops/lab/sandbox.mjs" "$work/ops/lab/"
cp -R "$center/src/server" "$center/src/lib" "$work/src/"
cp -R "$center/drizzle" "$center/tsconfig.json" "$center/package.json" "$work/"
for name in postgres protocol fixtures; do
  cp "$center/tests/support/$name.ts" "$work/tests/support/"
done
if [ "$(uname -s)" = Darwin ]; then
  cp -cR "$center/node_modules" "$work/"
else
  cp -R "$center/node_modules" "$work/"
fi
cp "$app/tests/integration/authority.mjs" "$app/tests/integration/authority-gateway.mjs" "$work/"
cd "$work"
work=$(pwd -P)
env -i PATH="$PATH" HOME="$work" TMPDIR="$work" COMMUNITY_ROOT="$app" \
  node --import tsx authority.mjs
