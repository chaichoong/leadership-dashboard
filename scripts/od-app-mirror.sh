#!/bin/bash
# Stand-in host for app.operationsdirector.co.uk (28 Nov 2026).
#
# Why: GitHub flagged the chaichoong account after its forced password reset at 13:18 UTC on
# 28 Nov 2026. A flagged account is hidden from the public, so every GitHub Pages site on it,
# the app included, returned "Site not found" and no Pages build has run since 11:32 UTC.
# Kevin approved moving the app to Cloudflare the same day: the Worker "od-app" serves the same
# files from main, on the same address, through the route app.operationsdirector.co.uk/* on the
# proxied DNS record (the record still names chaichoong.github.io, so going back to GitHub is
# one proxy toggle and deleting the route).
#
# What it does: when origin/main has moved since the last deploy, it exports that commit,
# drops .claude and .github (the app never loads them), and deploys it as Worker static
# assets with wrangler (this Mac's wrangler sign-in). launchd runs it every 5 minutes through
# ~/tools/run-job.sh as the job od-app-mirror.
#
# Retire it when GitHub Pages serves the app again: unload the job, delete the route, turn the
# DNS proxy off, delete this file.

set -euo pipefail

# launchd's PATH has no node. nvm's current install first, then the newest nvm node.
NODE_BIN="/Users/kevinbrittain/.nvm/versions/node/v24.15.0/bin"
if [ ! -x "$NODE_BIN/npx" ]; then
  NODE_BIN="$(dirname "$(ls -d /Users/kevinbrittain/.nvm/versions/node/*/bin/npx 2>/dev/null | sort -V | tail -1)")"
fi
if [ ! -x "$NODE_BIN/npx" ]; then
  echo "ERROR: od-app-mirror: no npx found" >&2
  exit 1
fi
export PATH="$NODE_BIN:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"

REPO="/Users/kevinbrittain/Projects/leadership-dashboard"
STATE_DIR="/Users/kevinbrittain/knowledge-os/logs/od-app-mirror"
STATE="$STATE_DIR/last-deployed-sha"
mkdir -p "$STATE_DIR"

git -C "$REPO" fetch -q origin main
SHA="$(git -C "$REPO" rev-parse origin/main)"

if [ -f "$STATE" ] && [ "$(cat "$STATE")" = "$SHA" ]; then
  exit 0
fi

WORK="$(mktemp -d -t od-app-mirror)"
trap 'rm -rf "$WORK"' EXIT
mkdir "$WORK/site"
git -C "$REPO" archive "$SHA" | tar -x -C "$WORK/site"
rm -rf "$WORK/site/.claude" "$WORK/site/.github" "$WORK/site/.gitignore"

cat > "$WORK/wrangler.toml" <<'EOF'
name = "od-app"
compatibility_date = "2025-10-01"
routes = [
  { pattern = "app.operationsdirector.co.uk/*", zone_name = "operationsdirector.co.uk" }
]
workers_dev = false

[assets]
directory = "./site"
html_handling = "auto-trailing-slash"
not_found_handling = "none"
EOF

cd "$WORK"
CI=1 npx --prefix "$REPO" wrangler deploy -c wrangler.toml

echo "$SHA" > "$STATE"
echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) deployed $SHA"
