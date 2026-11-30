#!/usr/bin/env bash
# Moves uploaded EDGE installers into place only when their SHA256 matches the local build.
set -euo pipefail
D=/root/projects/public-credit/edgefolio/VPS/marketing/downloads
cd "$D"
SETUP=1f5aa944c33e7753b4644d154b1d22653de3c0b7a90cb993a0d2f2aa83150b1e
PORT=780ee3691ff801dc4c07e339e56ca49d9cad147523e88e57cc40f161a564375b
sha256sum EdgeFolio-Setup.exe.part | grep -q $SETUP && mv EdgeFolio-Setup.exe.part EdgeFolio-Setup.exe && echo "setup ok"
sha256sum EdgeFolio-Portable.exe.part | grep -q $PORT && mv EdgeFolio-Portable.exe.part EdgeFolio-Portable.exe && echo "portable ok"
sha256sum EdgeFolio-Setup.exe EdgeFolio-Portable.exe
ls -la EdgeFolio-*.exe*
for p in /download /download/portable; do echo "$p $(curl -s -o /dev/null -w '%{http_code} %{size_download}' "https://edgefolio.iotsoft.in$p")"; done
