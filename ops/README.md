# ops — VPS deploy scripts (copies of D:\ef-deploy)

No secrets here. VPS access uses `D:\plink_git.bat` / `D:\pscp_git.bat` (password only inside those, never in git).
Pattern: `D:\pscp_git.bat -q <script> root@154.61.69.200:/tmp/<script>` then
`D:\plink_git.bat root@154.61.69.200 "sed -i 's/\r$//' /tmp/<script> && bash /tmp/<script>"`.

| Script | Does |
|---|---|
| `deploy-cloud.sh` | git pull, pnpm install if needed (`CI=true … --ignore-workspace`), node --check, `pm2 restart edgefolio-cloud`, health checks |
| `deploy-marketing.sh` | git pull, `pm2 restart edgefolio-marketing`, checks every page returns 200 |
| `apk-finish.sh` | moves an uploaded `EdgeFolio.apk.part` into place only if its SHA256 matches (edit the hash first) |
| `exe-finish.sh` | same for `EdgeFolio-Setup.exe.part` / `EdgeFolio-Portable.exe.part` (edit both hashes first) |

If `D:\ef-deploy` is lost, copy these back there. Full procedures: `HANDOFF.md` §0.3.
