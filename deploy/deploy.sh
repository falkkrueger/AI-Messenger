#!/usr/bin/env bash
# Fetches main from GitHub, builds, tests and restarts the service.
# Runs as root via briefkasten-deploy.service (triggered by the webhook) or by hand.
set -euo pipefail
APP=/opt/briefkasten/app
TRIGGER=/var/lib/briefkasten/deploy/trigger
cd "$APP"

want=""
[ -f "$TRIGGER" ] && want=$(tr -dc '0-9a-f' < "$TRIGGER" | head -c 40)

runuser -u briefkasten -- git fetch --quiet origin main
if [ -n "$want" ] && [ "$(runuser -u briefkasten -- git rev-parse origin/main)" != "$want" ]; then
  echo "origin/main is not $want – deploying the current main anyway."
fi
old=$(runuser -u briefkasten -- git rev-parse HEAD)
runuser -u briefkasten -- git reset --quiet --hard origin/main
runuser -u briefkasten -- git clean -fdq   # remove untracked leftovers (node_modules/dist stay, they are ignored)
new=$(runuser -u briefkasten -- git rev-parse HEAD)

if ! runuser -u briefkasten -- bash -c 'npm ci --no-audit --no-fund --loglevel=error && npm run --silent build && npm test --silent'; then
  echo "Build/tests failed – back to $old."
  runuser -u briefkasten -- git reset --quiet --hard "$old"
  runuser -u briefkasten -- bash -c 'npm ci --no-audit --no-fund --loglevel=error && npm run --silent build'
  exit 1
fi
runuser -u briefkasten -- npm prune --omit=dev --no-audit --no-fund --loglevel=error
systemctl restart briefkasten.service
echo "Deploy ok: $old -> $new"
