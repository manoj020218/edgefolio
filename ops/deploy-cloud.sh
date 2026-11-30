#!/usr/bin/env bash
set -euo pipefail
cd /root/projects/public-credit/edgefolio
echo "== git: $(git rev-parse --short HEAD) -> pulling"
git pull --ff-only origin master 2>&1 | tail -2
echo "   now $(git rev-parse --short HEAD)"
cd VPS/cloud
# Install production packages when the lockfile lists something node_modules lacks (e.g. exceljs).
if ! node -e "require('exceljs')" 2>/dev/null || [ pnpm-lock.yaml -nt node_modules/.modules.yaml ]; then
  echo "== pnpm install --prod --frozen-lockfile"
  CI=true pnpm install --prod --frozen-lockfile --ignore-workspace 2>&1 | tail -3
fi
node -e "require('exceljs')" && echo "   exceljs ok"
node --check src/routes/apk.js && node --check src/models.js && node --check src/routes/kiosk.js && node --check src/routes/owner.js
pm2 restart edgefolio-cloud --update-env >/dev/null
sleep 4
echo "== health: $(curl -s http://127.0.0.1:3090/health | head -c 80)"
echo "== public via nginx -> $(curl -s -o /dev/null -w '%{http_code}' https://edgefolio.iotsoft.in/cloud/api/v1/apk/work-assignments) (expect 401)"
echo "== kiosk route -> $(curl -s -o /dev/null -w '%{http_code}' https://edgefolio.iotsoft.in/cloud/api/v1/apk/kiosk/roster) (expect 401)"
