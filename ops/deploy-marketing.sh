#!/usr/bin/env bash
set -euo pipefail
cd /root/projects/public-credit/edgefolio
echo "== git: $(git rev-parse --short HEAD) -> pulling"
git pull --ff-only origin master 2>&1 | tail -1
echo "   now $(git rev-parse --short HEAD)"
pm2 restart edgefolio-marketing --update-env >/dev/null
sleep 3
for p in / /attendance-app /theme/site.css /theme/site.js /img/app-home.webp /img/app-live.webp /privacy-policy /sitemap.xml /download/apk; do
  echo "$p $(curl -s -o /dev/null -w '%{http_code}' "https://edgefolio.iotsoft.in$p")"
done
curl -s https://edgefolio.iotsoft.in/attendance-app | grep -o '<title>[^<]*' || true
curl -s https://edgefolio.iotsoft.in/ | grep -o 'href="/attendance-app"' | head -1 || true
curl -s https://edgefolio.iotsoft.in/privacy-policy | grep -o 'Last updated: [0-9]* [A-Za-z]* 2026' || true
