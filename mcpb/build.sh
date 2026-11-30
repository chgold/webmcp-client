#!/usr/bin/env bash
# Build goldnat-client-<version>.mcpb (Claude Desktop extension) from the
# PUBLISHED npm package, so the bundle holds exactly what `npx goldnat-client` runs.
# Usage: mcpb/build.sh   (version from manifest.json). Upload BOTH dist/goldnat-client-<ver>.mcpb and
# dist/goldnat-client.mcpb to the GitHub release; the stable name keeps the landing/hub download link valid.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
ver="$(node -p "require('$here/manifest.json').version")"
out="$here/dist"
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
cp "$here/manifest.json" "$here/icon.png" "$stage/"
mkdir -p "$stage/server"
cat > "$stage/server/package.json" <<JSON
{ "name": "goldnat-client-mcpb-server", "private": true, "version": "$ver",
  "dependencies": { "goldnat-client": "$ver" } }
JSON
(cd "$stage/server" && npm install --omit=dev --no-audit --no-fund --ignore-scripts >/dev/null)
installed="$(node -p "require('$stage/server/node_modules/goldnat-client/package.json').version")"
[ "$installed" = "$ver" ] || { echo "npm gave goldnat-client $installed, expected $ver" >&2; exit 1; }
npx -y @anthropic-ai/mcpb@2.1.2 validate "$stage/manifest.json"
mkdir -p "$out"
npx -y @anthropic-ai/mcpb@2.1.2 pack "$stage" "$out/goldnat-client-$ver.mcpb"
cp "$out/goldnat-client-$ver.mcpb" "$out/goldnat-client.mcpb"   # stable name: releases/latest/download/goldnat-client.mcpb
(cd "$out" && sha256sum "goldnat-client-$ver.mcpb" > "goldnat-client-$ver.mcpb.sha256")
echo "built $out/goldnat-client-$ver.mcpb"
