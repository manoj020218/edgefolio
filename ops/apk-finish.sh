D=/root/projects/public-credit/edgefolio/VPS/marketing/downloads
cd $D; ls -la EdgeFolio.apk*
if [ -f EdgeFolio.apk.part ] && sha256sum EdgeFolio.apk.part | grep -q 8ea3f4ce8a8d4d8455c436a893ad5cf78a2621da882870742719ff081dbe9002; then mv EdgeFolio.apk.part EdgeFolio.apk; fi
sha256sum EdgeFolio.apk
for p in kiosks kiosk/roster requests approvals; do echo "$p $(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3090/api/v1/apk/$p)"; done
cd /root/projects/public-credit/edgefolio && echo "cloud at $(git rev-parse --short HEAD)"
