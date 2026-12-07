#!/usr/bin/env bash
# Holt main von GitHub, baut, testet und startet den Dienst neu.
# Läuft als root über briefkasten-deploy.service (ausgelöst vom Webhook) oder von Hand.
set -euo pipefail
APP=/opt/briefkasten/app
TRIGGER=/var/lib/briefkasten/deploy/trigger
cd "$APP"

want=""
[ -f "$TRIGGER" ] && want=$(tr -dc '0-9a-f' < "$TRIGGER" | head -c 40)

runuser -u briefkasten -- git fetch --quiet origin main
if [ -n "$want" ] && [ "$(runuser -u briefkasten -- git rev-parse origin/main)" != "$want" ]; then
  echo "origin/main ist nicht $want – trotzdem den aktuellen Stand von main deployen."
fi
old=$(runuser -u briefkasten -- git rev-parse HEAD)
runuser -u briefkasten -- git reset --quiet --hard origin/main
runuser -u briefkasten -- git clean -fdq   # nicht versionierte Reste weg (node_modules/dist bleiben, sind ignoriert)
new=$(runuser -u briefkasten -- git rev-parse HEAD)

if ! runuser -u briefkasten -- bash -c 'npm ci --no-audit --no-fund --loglevel=error && npm run --silent build && npm test --silent'; then
  echo "Bauen/Tests fehlgeschlagen – zurück auf $old."
  runuser -u briefkasten -- git reset --quiet --hard "$old"
  runuser -u briefkasten -- bash -c 'npm ci --no-audit --no-fund --loglevel=error && npm run --silent build'
  exit 1
fi
runuser -u briefkasten -- npm prune --omit=dev --no-audit --no-fund --loglevel=error
systemctl restart briefkasten.service
echo "Deploy ok: $old -> $new"
