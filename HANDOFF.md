# EdgeFolio — Marketing, Licensing & Distribution HANDOFF

**Last updated:** 2026-11-30 (see §0 RESUME HERE — full recall sheet)
**Covers:** the self-serve onboarding flow, the free-forever licensing model, the
installer/distribution pipeline, and everything found broken and fixed along the way.
**Read this before touching `/onboard`, `VPS/marketing/`, the billing-server EdgeFolio
routes, or the Electron installer build.**

Testing of this work by the product owner is still pending as of this writing — treat
everything below as "implemented and deployed" but **not yet end-to-end verified by a
real user on a clean machine**. Update this doc with results once that happens.

---

## 0. RESUME HERE — full recall sheet (state 2026-11-30, everything committed, pushed and live)

> After a restart / power cut / new Claude session: read this whole section first. It says what exists,
> where the code is, and the exact commands for every build, test and deploy. Nothing is half-done.
> Status: **waiting for owner feedback** from phone/PC testing (§0.6). Resume by asking for that feedback.

### 0.1 What is live

| Part | Version / commit | Where | Notes |
|---|---|---|---|
| Cloud API | git `bbea33e` (code from `0e7805a`) | VPS `/root/projects/public-credit/edgefolio/VPS/cloud`, PM2 `edgefolio-cloud`, port 3090, public `https://edgefolio.iotsoft.in/cloud/api/v1/...` | Node 20 + Express + Mongoose (MongoDB 4.4 on the VPS, auth on). Tests 70/70. |
| Android app "EdgeFolio by Jenix" | **1.0.46** (versionCode 56), package `in.iotsoft.edgefolio` | Play Console → Closed testing **Alpha** (uploaded 2026-11-30); website `https://edgefolio.iotsoft.in/download/apk` | APK SHA256 `8ea3f4ce8a8d4d8455c436a893ad5cf78a2621da882870742719ff081dbe9002`. AAB `APK/play-store-assets/release/edgefolio-1.0.46-56.aab`. |
| EdgeFolio for Windows (EDGE) | **1.0.14** | website `/download` (Setup) and `/download/portable` | Setup SHA256 `1f5aa944c33e7753b4644d154b1d22653de3c0b7a90cb993a0d2f2aa83150b1e`, Portable `780ee3691ff801dc4c07e339e56ca49d9cad147523e88e57cc40f161a564375b`. Tests 17/17. |
| Marketing site | git `bbea33e` | VPS `.../edgefolio/VPS/marketing`, PM2 `edgefolio-marketing`, port 3080, `https://edgefolio.iotsoft.in` | New mobile-first theme, `/attendance-app` page, privacy effective 30 Nov 2026. |
| Face-template purge | done 2026-11-30 | — | 2 legacy templates removed, 0 left. Server keeps only "enrolled" markers. |

### 0.2 What the product does now (feature map → code → plan doc)

Plan docs hold the owner's decisions, the API contracts and an "As built" section each:
`APK/ATTENDANCE_RULES_PLAN.md` (shifts, holidays, day status, net hours, calendar, CSV),
`APK/LEAVE_AND_LATE_PLAN.md` (late/early marks, requests, leave quota + approval; §8 PC-linked leave sync),
`APK/KIOSK_FACE_XLSX_PLAN.md` (Excel export, face templates on device, kiosk phones, Windows card).

Two kinds of company:
- **App-only (cloud) company** — created in the app ("Create company", Google sign-in). Cloud is master.
- **PC-linked company** — EDGE connected from Settings → Cloud Attendance (licence key). **EDGE is master**
  (employees, shifts, holidays, leave decisions); the app is read-only for those and the cloud answers
  `409 MANAGED_IN_EDGE` to edits.

| Feature | Cloud (VPS/cloud/src) | App (APK/mobile/src) | EDGE |
|---|---|---|---|
| Login, company code, Google sign-in without code, company rename | `routes/apk.js` (auth/login), `routes/owner.js` (signup, auth/google, PATCH /company) | `pages/ServerSetupPage.tsx`, `components/GoogleCompanySignIn.tsx`, `pages/admin/CompanyPage.tsx` | — |
| Face attendance (own phone): face + blink on device, GPS, offline queue | `routes/apk.js` (`/attendance`, `/attendance/checkout`, `recordCheckIn/recordCheckOut`, faces endpoints) | `pages/AttendancePage.tsx`, `pages/employee/FaceEnrollPage.tsx`, `lib/faceStore.ts` (template on phone, key `ef_face_<ORG>_<empId>`), `lib/offlineQueue.ts` | LAN mode keeps templates on the PC |
| Kiosk phones (shared phone, 1:N match, server decides in/out) | `routes/kiosk.js`, models `Kiosk`, `KioskEnrolment` | `pages/admin/KioskPhonesPage.tsx`, `pages/kiosk/KioskPairPage.tsx`, `pages/kiosk/KioskPage.tsx`, `lib/kiosk.ts` | punches reach EDGE through normal punch sync |
| Shifts, lunch, weekly off, holidays (+ suggested Indian list) | `lib/shifts.js`, `lib/dayStatus.js`, `data/holidaySuggestions.js` | `pages/admin/ShiftsPage.tsx`, `HolidaysPage.tsx`, `components/HolidaySuggestions.tsx` | shifts pushed by `cloudSyncService.readReference` |
| Day status, net hours, late/early marks, monthly calendar | `lib/dayStatus.js` (`computeDay`, `lateEarly`, `monthDays`, `summarize`) | `components/AttendanceCalendarDrawer.tsx` | — |
| Requests (9 types) + leave quota + approvals | `routes/requests.js`, `lib/leave.js`, model `EmployeeRequest` | `pages/employee/NewRequestPage.tsx`, `RequestsPage.tsx`, `pages/admin/ApprovalsPage.tsx`, `LeaveTypesPage.tsx` | — |
| PC-linked leave: app request → PC decides → back to phone | `routes/requests.js` (onPc rules), `routes/sync.js` (`/leave-requests`, `/leave-requests/ack`, `PUT /leaves`, employee `leaveBalance`) | no app change | `backend/services/cloudSyncService.js` step 4 (`applyCloudLeaveRequests`, `readLeaves`), ids `CLOUD-<cloud id>` |
| Monthly export: CSV, CSV for Excel, real .xlsx (Summary/Daily/Leave) | `routes/owner.js` (`monthExport`, `/reports/attendance.csv`, `.xlsx`; exceljs) | `pages/admin/CompanyPage.tsx` export buttons | — |
| Push notifications + inbox | `lib/notify.js`, `lib/push.js` (Firebase Admin; key in `/root/secrets`) | `lib/push.ts`, `lib/notifications.tsx` | — |
| "EdgeFolio for Windows" card (app-only companies) | — | `components/DesktopCard.tsx` on Company + Payroll pages | — |
| Marketing site | `VPS/marketing/server.js` (Express static, `/download*` routes) | — | — |

Marketing site files: `index.html` (home, Windows software + app section), `attendance-app.html` (phone app
landing: "your phone is the attendance machine", app-vs-machine flip cards), `theme/site.css` + `theme/site.js`
(shared theme: scroll reveal `[data-reveal]`, `.flip` tap-to-reveal, `.type[data-words]` typewriter, `.acc`
accordion, `.dock` mobile CTA), `img/app-home.webp`, `img/app-live.webp` (cropped from
`APK/play-store-assets/screenshots`), `privacy-policy.html`, `terms-and-conditions.html`, `sitemap.xml`.
Installers/APK live in `VPS/marketing/downloads/` (gitignored, uploaded by hand).

### 0.3 Toolchain — exact commands (Windows PC, repo `D:\IOT Device\Salary_On\smart_salary\EdgeFolio`)

Shells: Claude Code has Git Bash (`Bash` tool) and PowerShell 5.1. Use Bash for local work; use PowerShell
only to call `D:\plink_git.bat` / `D:\pscp_git.bat` (VPS access, password inside the .bat, never in git).
**Never put a multi-part remote command inline in PowerShell** (quoting breaks) — always pscp a script
from `D:\ef-deploy\` and run it. Copies of all deploy scripts are in the repo at `ops/` (no secrets).

| Task | Command |
|---|---|
| Cloud tests | `cd VPS/cloud && MONGOMS_VERSION=4.4.29 npm test` (in-memory Mongo; ~3 min; if many fail at once, the PC was busy — rerun) |
| Cloud packages | **pnpm** (`VPS/cloud/pnpm-lock.yaml`): `pnpm add <pkg>@<exact> --save-exact` |
| EDGE tests | `cd EDGE && ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron --test tests/integration/*.test.js` |
| App typecheck + web build | `cd APK/mobile && npx tsc --noEmit && npm run build` (npm, not pnpm) |
| App release build | bump `APK/mobile/android/app/build.gradle` (versionCode + versionName) **and** `APK/mobile/package.json`, then `cd APK/mobile && npm run build && npx cap sync android && cd android && ./gradlew.bat assembleRelease bundleRelease` (~8 min). Outputs: `android/app/build/outputs/apk/release/app-release.apk`, `.../bundle/release/app-release.aab`, `.../mapping/release/mapping.txt` |
| App release files | `cp app-release.aab APK/play-store-assets/release/edgefolio-<ver>-<code>.aab`, mapping → `mapping-<ver>.txt`, APK → `VPS/marketing/downloads/EdgeFolio.apk` (all gitignored) |
| EDGE installer | bump `EDGE/package.json` version, `cd EDGE && npm run build:exe` (~5 min) → repo-root `dist-exe/EDGEFOLIO Setup <ver>.exe` and `dist-exe/EDGEFOLIO <ver>.exe`; copy to `VPS/marketing/downloads/EdgeFolio-Setup.exe` / `EdgeFolio-Portable.exe` |
| Deploy cloud | `D:\pscp_git.bat -q D:\ef-deploy\deploy-cloud.sh root@154.61.69.200:/tmp/deploy-cloud.sh` then `D:\plink_git.bat root@154.61.69.200 "sed -i 's/\r$//' /tmp/deploy-cloud.sh && bash /tmp/deploy-cloud.sh"` (git pull, `CI=true pnpm install --prod --frozen-lockfile --ignore-workspace` when needed, node --check, pm2 restart, health + 401 checks) |
| Deploy marketing | same pattern with `deploy-marketing.sh` (git pull, `pm2 restart edgefolio-marketing`, checks every page = 200) |
| Upload website APK | pscp `VPS\marketing\downloads\EdgeFolio.apk` → `root@154.61.69.200:/root/projects/public-credit/edgefolio/VPS/marketing/downloads/EdgeFolio.apk.part`; put the new SHA256 into `D:\ef-deploy\apk-finish.sh`; pscp + run it (moves only if the hash matches) |
| Upload EDGE installers | pscp both `.exe` as `*.exe.part` to the same downloads folder; put both hashes into `exe-finish.sh`; pscp + run it |
| Play upload | owner does it: Play Console → EdgeFolio by Jenix → Test and release → Closed testing → **Alpha** → Create release → upload the AAB → Send for review. ReTrace mapping is inside the AAB (no separate upload). Claude must never type passwords in Play Console. |
| Face purge (if ever needed again) | on VPS: `cd .../VPS/cloud && node scripts/purge-face-embeddings.js` (count) then `--yes` |
| Local preview of marketing | `cd VPS/marketing && python -m http.server 8765 --bind 127.0.0.1`, open in Chrome (Claude in Chrome); phone width check: load the page in a 390px `<iframe>` (window resize does not work) |

Permissions: Claude Code **auto mode blocks production deploys** — the owner switches to **manual mode** and says
"deploy". Commit/push only when asked; commit messages end with the Co-Authored-By line.
Sub-agents: owner's workflow = Fable plans/reviews, Sonnet agents code (Agent tool, `model: "sonnet"`). Never put
`NODE_TLS_REJECT_UNAUTHORIZED=0` in a prompt or command — the safety classifier blocks it (plain installs work).

### 0.4 Secrets and accounts (locations only — never copy values into git)
- VPS `root@154.61.69.200`: password only inside `D:\plink_git.bat` / `D:\pscp_git.bat`.
- Cloud env: VPS `.../VPS/cloud/.env` (Mongo URL with app user, JWT secret, Google client ids). MongoDB auth admin
  creds: Claude memory (Jenix Community). Firebase service account + OAuth client secret: VPS `/root/secrets`,
  locally `D:\IOT Device\Salary_On\goolgle`.
- Android signing: see `APK/APK_BUILD_TRACKER.md` / Claude memory `project_edgefolio_mobile.md` (keystore outside git).
- Support WhatsApp/email: only in the app UI (and already on the site's contact section) — never add more to git.
- No pricing / payment wording anywhere users see (the Windows software is "free"; the app is "free early access").

### 0.5 Gotchas learned (each cost time)
- pnpm on the VPS without `--ignore-workspace` picks up a parent workspace and fails; without `CI=true` it refuses (no TTY).
- PowerShell inline quoting breaks remote commands → script files only.
- Bash heredocs containing `'"'` sequences can break → write files with the Write tool, then run them.
- The Claude scratchpad temp folder is wiped on restart → anything durable goes to `D:\ef-deploy` or the repo.
- Running cloud tests while Gradle builds makes `apk.test.js` time out — rerun alone.
- A kiosk punch's `time` is local `HH:MM:SS` (not ISO). Kiosk punches skip the geofence by design.
- EDGE `leave_requests.days` stores 0.5 for half days; EDGE status may be `cancelled` for app cancels.

### 0.6 Waiting on the owner (resume here with their feedback)
1. Phone test 1.0.46: Excel export opens in Excel; Face ID enrol + attendance; Company → Kiosk phones → Add →
   pair a 2nd phone ("Set up this phone as an attendance kiosk") → enrol 2 staff → scan in/out → revoke;
   leave request → Approvals; Late/Early chips; Google sign-in without company code.
2. Testers who had not marked attendance on 1.0.46 before the purge must ask HR for a Face ID re-capture.
3. Play Console **Data safety**: face data processed on device, not collected by our servers.
4. PC-linked leave test with EDGE 1.0.14: phone leave request → EDGE Leave Management shows "[From app]" →
   approve on PC → phone shows Approved + notification.
5. Marketing: owner reviews `/attendance-app` and the new home page on a phone.

### 0.7 Backlog (not started)
- Owner to verify 2026 festival dates in `VPS/cloud/src/data/holidaySuggestions.js`; add next year's table yearly.
- Play production needs 12 testers opted in for 14 consecutive days.
- Ideas raised but not built: office area (geofence) settings for app-only companies (today only via EDGE);
  kiosk keep-screen-awake plugin; iPhone app.
- Keep §5 "Current live installer" hashes in sync with each EDGE build.

---

## 1. Three repos are involved

| Repo | Local path | Deploy method | Live at |
|---|---|---|---|
| EdgeFolio (this repo) | `D:\IOT Device\Salary_On\smart_salary\EdgeFolio` | `git push` → VPS `git pull` + `pm2 restart edgefolio-marketing` | edgefolio.iotsoft.in |
| Billing platform | `D:\IOT Device\Billing at IOT soft` | **NOT git-based on the VPS** — manual `pscp` of changed files to `/var/www/billing-platform`, then `pm2 reload billing-platform`. See §7. | iotsoft.in (billing API + superadmin dashboard) |
| — | VPS | 154.61.69.200, SSH via PLINK only (`D:\plink_git.bat`, `D:\pscp_git.bat` — password embedded, not in git) | — |

The EdgeFolio Electron desktop app (`EDGE/`) lives in this same repo but is **not
deployed to the VPS** — it's built locally with electron-builder and the resulting
installer is uploaded to `VPS/marketing/downloads/` (see §5).

---

## 2. What shipped

### 2.1 Marketing site (`VPS/marketing/`)
- SEO: `robots.txt`, `sitemap.xml`, JSON-LD structured data, OG/Twitter tags, favicon (the
  site had none of this before).
- New page **`/onboard`** — public self-serve signup, UI shape borrowed from Jenix
  Community One's `/onboard` (card-sectioned form → success screen with a copyable
  license key), re-themed to EdgeFolio's dark blue/cyan palette. Optional **Agent Code**
  field, optional **"Sign in with Google"** quick-fill (verifies email server-side only —
  does not create an account, does not gate signup).
- `server.js` additions: `POST /api/onboard` (proxies to billing server, keeps the billing
  API base + any secrets out of the browser), `GET /api/onboard/google-config`,
  `POST /api/onboard/google-verify`.
- `/download` and `/download/portable` serve the installer directly from
  `VPS/marketing/downloads/` (gitignored via the repo's `*.exe` rule — never committed,
  always deployed via `pscp`).
- **All GitHub references removed** from the site and legal pages — the "View on GitHub"
  CTA, contact rows, and the GitHub-Releases download fallback are gone. That fallback
  redirected to `github.com/manoj020218/edgefolio/releases`, which has **zero releases
  published** — it was silently broken.
- `/onboard` never lets a signup failure block getting the app: there's always a
  "download directly, no form required" link, and any signup error (duplicate, network,
  server) also surfaces a direct download link inline.

### 2.2 Licensing model — now genuinely free forever
Local/offline EdgeFolio has no marginal hosting cost, so it was wrong to frame it as a
180-day/25-employee trial. Changed in `billing-server/src/controllers/edgefolio.controller.js`:
- `expiresAt` is pushed **99 years out** at signup (not nullable — kept the existing
  Date field type to avoid touching the client-side expiry state machine; it just never
  fires in practice).
- `plan.maxEmployees` is **`null` (unlimited)** instead of defaulting to 25.
  `EdgeLicense.js` schema default was also changed from `25` to `null`. Every place that
  reads `maxEmployees` (EDGE employee-limit gate, Settings display, billing dashboard
  table) already treats falsy/null as "no limit" — verify this holds if you add new
  consumers of `plan.maxEmployees`.
- `status: 'trial'` is **kept as the internal enum value** (schema unchanged, to avoid
  disrupting existing production records) but now means "registered, not on a paid cloud
  plan" — not a time-limited trial. `status: 'active'` is reserved for a future paid
  cloud-service tier (sync/backup/mobile access) that doesn't exist yet.
- **Important fix inside `edgeLicense.service.js`:** the signed JWT license had its own
  `expiresIn: '400d'` on top of the payload's `expiresAt` field. With a 99-year
  `expiresAt`, that 400-day JWT-level cap would have silently broken license verification
  for any machine offline for more than ~13 months — exactly the offline-first use case
  this app targets. Removed `expiresIn` entirely; the app already validates the payload's
  own `expiresAt`, not the JWT's `exp` claim (see the comment in `licenseService.js`).
- All marketing/in-app copy changed from "180 days free" / "25 employees" to "free
  forever" / "unlimited" — `index.html`, `onboard.html`, `ActivationPage.jsx`.

### 2.3 Agent code
Optional referral field, mirrors how Jenix Community's bridge already handled it:
entered on `/onboard` → passed through `/api/onboard` → `Client.agentCode` (new field on
the shared `Client` model in billing-server — used by many products, so keep this field
generic if you touch it) → surfaced in the superadmin dashboard (`EdgeLicenseTable.tsx`,
plus a "Via Agent Code" summary card in `EdgeFolio.tsx`). **No validation against a real
agent/salesman registry** — it's stored as free text, same as Jenix's implementation.
There IS an existing `Salesman` model with `salesmanCode` in billing-server that this
could eventually reconcile against for real commission attribution, but that's not wired
up (deliberately out of scope — see the commit message on `fab4d05`/`0beb7eb`).

### 2.4 Announcement banner (replaces the GitHub auto-updater)
`electron-updater`'s GitHub Releases check was **permanently broken** — confirmed via the
GitHub API that `github.com/manoj020218/edgefolio` has **zero releases ever published**.
Every installed copy hit this on every launch, and — worse — the failure crashed onto
the login screen as a full-screen wall of raw text (see §3.1).

Fix: `electron/updater.js`'s `checkForUpdates()` calls are **commented out** (not
deleted — re-enable once a real `electron-builder --publish` pipeline with actual
GitHub Releases exists). Replaced with a lightweight in-app announcement system:

- `billing-server`: `EdgeAnnouncement` model (single active document), included in every
  `POST /api/edgefolio/heartbeat` response as `announcement: {message, url, level} | null`.
  Superadmin CRUD at `GET/PUT/DELETE /superadmin/edgefolio/announcement`, editable from
  the billing dashboard (`EdgeAnnouncementPanel.tsx` — its own component file, not inlined
  in the page, per the "16+ products share this billing codebase" organization
  requirement — **keep doing this for any future EdgeFolio-specific dashboard UI**).
- `EDGE`: `licenseService.js` caches the announcement to `announcement.json` (alongside
  `license.json`, same `STORAGE_BASE`) on every successful heartbeat. New public route
  `GET /license/announcement`. New `AnnouncementBanner.jsx` frontend component, fetched
  once on mount, dismissal remembered per-message-text in `localStorage`.
- Freshness is tied to the heartbeat cadence: **up to 24h lag** between publishing an
  announcement and it reaching installed apps (heartbeat runs 60s after app launch, then
  every 24h). That's acceptable for this use case — it's not meant to be real-time.

### 2.5 Installer / publisher metadata
The shipped `.exe`'s Windows version resource had **`CompanyName` blank** (missing
`author` field in `EDGE/package.json` — the build log literally warned about this) and
**`LegalCopyright: "Copyright © 2026 Jenix"`** (leftover from an unrelated product,
contradicting `ProductName: EDGEFOLIO`). Fixed: added `author: {name: "IOTSoft", ...}` to
`package.json`, changed `build.copyright` to IOTSoft. Verified via
`(Get-Item $exe).VersionInfo` before/after. Also fixed the same "Jenix" leftover in the
`LoginPage.jsx`/`ActivationPage.jsx` footer copyright text (`© 2026 EDGEFOLIO by Jenix` →
`by IOTSoft`) — **grep for "Jenix" before assuming a match is this bug**; most hits in
this codebase are the legitimate "Jenix OEM" attendance-machine brand integration
(`attendanceController.js`, `ImportModal.jsx`, `u5MachineService.js` — those are correct,
don't touch them).

### 2.6 Real bugs found during testing (not cosmetic)
- **`backend/utils/logger.js` called `path.join()` without ever `require('path')`.**
  Every single log write silently failed with `"path is not defined"`, meaning **no logs
  were ever written to disk in the packaged app** — a real operational blind spot. Fixed;
  verified `server.log`/`sync.log`/`backup.log` now actually appear in
  `%APPDATA%\edgefolio\logs`.
- **`App.jsx`'s boot-time license check silently treated ANY failure as "backend
  offline, proceed anyway"** and fell through to a non-functional login screen with zero
  indication anything was wrong. Reproduced a real (transient) case of this: a freshly
  built installer's backend threw `ENOTDIR` on its very first launch (did not reproduce
  on a second launch of the identical build — most likely Avast actively scanning the
  freshly-written ~90MB of files at that exact moment; see §6). Fixed: `App.jsx` now
  retries the license check up to 5× (1.5s apart) before giving up, and shows an actual
  "Could not start EDGEFOLIO" error screen with a retry button instead of silently
  faking "ok".
- `main.js`'s backend-startup `catch` block now logs `err.stack`, not just `err.message`
  — use this if a similar startup failure needs diagnosing again.

---

## 3. Distribution problem: unsigned installer + Windows/AV trust

This is **unresolved** and will keep causing support friction until addressed.

### 3.1 What happened
A user tried to run a downloaded installer and got *"Windows cannot access the specified
device, path, or file. You may not have the appropriate permissions to access the
item."* — this is antivirus quarantine (confirmed the user's machine runs Avast with
active TLS interception), not a packaging bug. Checksum-verified the hosted file matched
the local build byte-for-byte.

### 3.2 Why (evidence-based, not guesswork)
Compared against a real competitor: a Chinese access-control vendor's `setup.exe`
(`E:\D Manoj PC\56 Gate Controller\LP01\AccessControl20.en\setup.exe`) is **also
completely unsigned** (`Get-AuthenticodeSignature` → `NotSigned`) but apparently causes
no warnings. The difference isn't signing — it's:
1. **Size/shape**: their installer is 248KB (native Win32/Delphi); ours is ~89MB
   (Electron + bundled Chromium + NSIS). Large generic-packed installers are exactly the
   heuristic profile AV engines are tuned to distrust, because that's the cheapest way to
   build a convincing fake installer.
2. **Reputation is earned by volume+age of the exact same file hash**, not just by
   signing. Since ~2020 Microsoft SmartScreen only gives *instant* trust to **EV**
   (Extended Validation) certificates — a standard/cheap cert does **not** skip the
   reputation-building requirement. Their installer has presumably circulated unchanged
   across thousands of installs for years. **Every time we rebuild the EdgeFolio
   installer, the hash changes and the reputation clock resets to zero** — and this
   session rebuilt it multiple times while fixing bugs. Don't rebuild casually; batch
   fixes and rebuild once per release, not per fix.

### 3.3 What was decided (given zero income from this product)
- **No code-signing cert purchased** — not worth ₹20-30k/year for a free project, and a
  standard (non-EV) cert wouldn't even fix the SmartScreen dialog (only EV does).
- **Not yet done**: submitting the current installer hash to Microsoft Defender
  (wdsi/filesubmission) and Avast's false-positive form. Worth doing for the *current*
  hash before it changes again. Both are free, take days-to-weeks to propagate, and don't
  fully solve it for every other AV vendor.
- Considered and **rejected for now**: switching frameworks (Tauri / WebView2 / bundled-
  backend-opened-in-system-browser) to shrink the installer. Would reduce heuristic risk
  somewhat but is a real multi-week rewrite and doesn't fix the reputation-building
  problem either way. Revisit only if install-size/speed becomes its own complaint
  independent of the AV issue.
- On-page mitigation shipped instead: `/onboard`'s success screen and `/download` flow
  include plain-language instructions for clicking through the SmartScreen "More info →
  Run anyway" prompt.

**If this keeps blocking real customers, the actual fix is an EV code-signing
certificate** — that's the only thing that gives instant trust regardless of file-hash
reputation. Revisit if/when there's revenue.

---

## 4. Full install → uninstall test (passed)

Ran the real NSIS installer silently (`/S`), verified, then uninstalled silently (`/S
/allusers`), verified again. Results:

| Check | Result |
|---|---|
| Installs to `C:\Program Files\EDGEFOLIO` (per-machine, all-users — implicit default for `oneClick: false`, not something explicitly configured) | ✅ |
| Registry uninstall entry shows `Publisher: IOTSoft` | ✅ |
| Start Menu + Desktop shortcuts (all-users) | ✅ |
| App launches, no crash (4 processes — normal Electron main/renderer/GPU) | ✅ |
| Uninstaller removes Program Files, shortcuts, registry entry | ✅ |
| No leftover processes | ✅ |
| User data (`%APPDATA%\edgefolio`) preserved (`deleteAppDataOnUninstall: false`) | ✅ (intentional) |
| Empty `Program Files\EDGEFOLIO` folder left behind | ⚠️ trivial NSIS quirk, not a real leftover (confirmed not locked, just wasn't self-deleted) |

**Gotcha discovered during this testing**: because `deleteAppDataOnUninstall: false`
preserves `%APPDATA%\edgefolio` across every reinstall, a **stale admin account from a
build months old** (`admin@edgefolio.com`, created 2026-05-01 — the original seeded
default account, since removed from source) was still sitting in this dev machine's
local SQLite DB and caused a confusing "why is it asking for a password I never set"
report during later end-user testing. This is a **shared-dev-machine testing artifact,
not a real bug** — a genuine customer's clean PC would never have this. If you need a
truly clean test on a reused machine, wipe `%APPDATA%\edgefolio` first.

---

## 5. Installer build & deploy — how to do it

```bash
cd EDGE
npm run build:exe          # produces dist-exe/EDGEFOLIO Setup 1.0.0.exe + portable
```
electron-builder auto-rebuilds `better-sqlite3` for Electron's ABI as part of this —
**don't worry about native-module ABI mismatches**, it's an N-API prebuilt binary and is
ABI-stable across Node/Electron by design (an earlier session hypothesis that this needed
manual rebuilding was a false alarm — see the commit history around 2026-08-11/12 if you
want the full reasoning trail).

Then copy + upload:
```bash
cp "dist-exe/EDGEFOLIO Setup 1.0.0.exe" "VPS/marketing/downloads/EdgeFolio-Setup.exe"
cp "dist-exe/EDGEFOLIO 1.0.0.exe"       "VPS/marketing/downloads/EdgeFolio-Portable.exe"
# then pscp both to root@154.61.69.200:/root/projects/public-credit/edgefolio/VPS/marketing/downloads/
# (these are gitignored via the repo's *.exe rule — always deployed by hand, never via git pull)
```
Verify with `certutil -hashfile ... SHA256` locally vs `sha256sum` on the VPS before
trusting a deploy — this caught a real upload-in-progress race once this session.

**Current live installer**: EdgeFolio v1.0.2, deployed 2026-09-03. `EdgeFolio-Setup.exe`
SHA256 `3226caa7de075a61672d64f479b8cabad944a07956dc38d38eaa3a0885ebd630`;
`EdgeFolio-Portable.exe` SHA256 `ba82693492fb955b80e8710a799ce6c09c4e6645f3bc689bc3b529e9529710d1`.
Built from commit `b57a91f` — this deploy
shipped the Salary Policy engine, Salary Structure engine, Designations management, and a
long-standing bug fix (`EDGE/backend/services/backupService.js`: `getDataInfo()`/
`buildPayload()` read `require('../../../package.json')`, one directory too high — it
silently threw and fell back to the hardcoded `'1.0.0'` default, so Settings → Data &
Backup always showed v1.0.0 regardless of the real installed version; fixed to
`../../package.json`).

**v1.0.3, deployed 2026-09-06.** `EdgeFolio-Setup.exe` SHA256
`c3c9446882a46492b3cce718fd5a9472b98089c404a9e53e9107106843dd61b8`;
`EdgeFolio-Portable.exe` SHA256
`0641eac4c6443ba16673df74f8eb7e758f5ab055ffe6990c89ae39e64f0d943c`. Built from commit
`6da59bc` (the release-signing gradle wiring landed one commit later, `2b3a4d6` —
desktop-side behavior unaffected, that commit only touches the mobile build). Verified:
SHA256 matched between local build and the VPS copy (`sha256sum` over plink),
`/download` and `/download/portable` both return 200 on a full download.

**Current live installer: v1.0.14, deployed 2026-11-30** (Setup SHA256 `1f5aa944c33e7753b4644d154b1d22653de3c0b7a90cb993a0d2f2aa83150b1e`, Portable `780ee3691ff801dc4c07e339e56ca49d9cad147523e88e57cc40f161a564375b`; upload as `.part` then `D:\ef-deploy\exe-finish.sh` checks + moves). Previous: **v1.0.13, deployed 2026-11-05.** `EdgeFolio-Setup.exe` SHA256
`59376f4e8341bbec58217467a0f14a2531563912a427ae94e9cc87220e3592a1`; `EdgeFolio-Portable.exe` SHA256
`e03305eb7c66cd977c3d1cc8e2e2e2fc5d46b573cc95bbbf3d944a647de5974e`. Verified SHA256 local = VPS. Adds
shift sync to the cloud (`readReference` sends `workingHours` + `shifts`, employees send `shiftId`;
cloud `routes/sync.js syncShifts/remapEdgeShifts`). Cloud live at `19546cd`; `/download/apk` = app
1.0.44 (`ad4cc29d…79fb3`): shifts/holidays/monthly calendar, suggested Indian holidays, Google sign-in
without a company code, owner edits company name. Play: 1.0.44 (54) sent for review 2026-11-05 with
the app-level trader declaration (ToS = /terms-and-conditions). Owner to verify 2026 festival dates in
`VPS/cloud/src/data/holidaySuggestions.js` (table needs a new year each year).

**Previous: v1.0.12, deployed 2026-11-03.** `EdgeFolio-Setup.exe` SHA256
`f6b6278c6fe58d0f3a3210578356a4c21eb57b0cfa70448bfaa5a164126bfc82`; `EdgeFolio-Portable.exe` SHA256
`0ff722140d2b7bd0184108c67ed4ddca51f81e29a361fd485a479f128d36a128`. Verified SHA256 local = VPS, both
download routes 200. Adds night shifts (services/shiftDay.js, employees.shift_id + Shift picker,
attendance_records.overnight). Not yet verified on a clean machine.

**Previous: v1.0.11, deployed 2026-11-03.** `EdgeFolio-Setup.exe` SHA256
`94f98660513e0093cbc555f283c037c48b6a8eff070edb36b1f689f0a012ff7f`; `EdgeFolio-Portable.exe` SHA256
`1b418fab63aa47ee76bb3864bd6450304ae9f972813252d1e478f7e163fb2eda`. Verified: SHA256 matched local vs
VPS; `/download` and `/download/portable` return 200 with the new sizes. Same backend as v1.0.10 plus the
latest commits (no PC-side night-shift change yet). `/download/apk` = app 1.0.41
(`bd00f518…2c5a`).

**Previous: v1.0.10, deployed 2026-11-02.** `EdgeFolio-Setup.exe` SHA256
`f3aa82fa1021dfee51f7925320ac424f4805e2a82a1d25f6089dad590c2e5abe`;
`EdgeFolio-Portable.exe` SHA256
`8dfe14a53037d4a4728940d3f6610279ef6d571e91ff73db388f45a4475734ff`. Verified: SHA256 matched
local vs VPS (`sha256sum` over plink); `/download` and `/download/portable` return 200 with the
new sizes. Adds (since v1.0.7): v1.0.8 visitor auto-ID, v1.0.9 Cloud Attendance connect, and the
phone-app backend pieces — Face ID re-capture needs HR/owner approval, notifications inbox
(`/apk/notifications*`), per-type Android channels on pushes. Not yet verified on a clean machine.

**Previous: v1.0.7, deployed 2026-11-01.** `EdgeFolio-Setup.exe` SHA256
`dc171341e8725f42837f65958f43cbcc832dfcba1c3606e337b013ab4a735f3a`;
`EdgeFolio-Portable.exe` SHA256
`9fdd1648e93cc855ccdcca1c43aeb0a7685b448ddbd0961b3c8a0239f0327bad`. Built from commit
`34aaf1e` + the 1.0.7 version bump. Verified: SHA256 matched between local build and the
VPS copy (`sha256sum` over plink), `/download` and `/download/portable` both return 200
with the new sizes. Not yet verified on a clean machine. Fixes machine-import commits
(`5f46e40`): a later commit no longer overwrites the day's earlier check-in (check-in =
earliest, check-out = latest across all commits), and U5 punches now produce a check-out
(they were staged with a hard-coded 'in' direction).

**Previous: v1.0.6, deployed 2026-11-01.** `EdgeFolio-Setup.exe` SHA256
`f3f0d9c19a3326d95e0fa075ebaca0534ffefbb82ab6d9e330725a163421f921`;
`EdgeFolio-Portable.exe` SHA256
`de76cd8ab15fea8384b925760ecf08304dfc3bb23abf496a2dc40a5db0397948`. Built from commit
`328eb86`. Verified: SHA256 matched between local build and the VPS copy (`sha256sum`
over plink), `/download` and `/download/portable` both return 200 with the new sizes.
Not yet verified on a clean machine. Adds U5 punch photos in Direct HTTP mode, kept on
the EDGE PC only (`EDGE/backend/services/u5PunchPhotos.js`): with Settings → U5 Machines →
"Save punch photos on this PC" on, each punch snapshot is written to
`<storage>/faces/punches/<date>/` and shown in Machine Import (face next to each unlinked
machine ID) and Attendance → Detail Punch Record (Photo column). Old photos are pruned by
the cleanup scheduler after N days (default 90).

**Previous: v1.0.5, deployed 2026-11-01.** `EdgeFolio-Setup.exe` SHA256
`7f44eff64e83bf2d5e8ed62af0f101a2eaa5142372d81c6cbd9c811c617d1c26`;
`EdgeFolio-Portable.exe` SHA256
`00034a744d101ef811c1db5413f90e63c341c42cef92b81a1debfc326f3f62cd`. Built from commit
`dc085b3`. Verified: SHA256 matched between local build and the VPS copy (`sha256sum`
over plink), `/download` and `/download/portable` both return 200 with the new sizes.
Not yet verified on a clean machine. Ships the U5 fixes found while building the visitor
auto-ID demo (`U5_VISITOR/README.md`): the U5 log is read in 8-row pages (only page 1 was
read before, so punches beyond 8 per poll were lost) and polls no longer overlap (that
double-staged records). Plus UI fixes: Add Employee errors inside the modal, compact
"+ Create New" department/designation input, one-click "Save Mappings & Commit" in
Machine Import.

**Previous: v1.0.4, deployed 2026-09-09.** `EdgeFolio-Setup.exe` SHA256
`ae6ad017afcbadceefc8e69d4f11093f0c92ee2d0b83831e5a4b3b348278693c`;
`EdgeFolio-Portable.exe` SHA256
`cb27980e1fe999f458e6f1b2d74e367f2474bd0d75cfc0e52fb121a2a9fd11fd`. Built from commit
`515e38a`. Verified: SHA256 matched between local build and the VPS copy (`sha256sum`
over plink), `/download` and `/download/portable` both return 200. Not yet re-verified
end-to-end on a clean machine by the product owner.
This deploy carries the backend half of the mobile push-notification and payroll-view
work (see `APK/mobile` git history for the mobile-side commits, which ship
independently as APK builds — this desktop release doesn't touch the mobile app):
- `EDGE/backend/services/fcmService.js` + `config/app.js`: Firebase Admin SDK service
  account now resolves from a fixed drop-in path (`<userData>/storage/
  firebase-service-account.json`) instead of requiring an env var a packaged Electron
  app has no way to set — this is what actually lets `POST /apk/broadcast` (and any
  future FCM feature) send real pushes.
- `GET /apk/payroll` + `GET /apk/payroll/:runId` — new read-only endpoints (hr-admin/
  owner only) backing the mobile Payroll view, reusing the same `payrollEngine`/
  serializers desktop's own PayrollPage.jsx uses. No desktop-side UI change.
This deploy is a large batch of mobile-APK-driven backend fixes accumulated over
2026-09-04 through 2026-09-06 (see `git log` for the full list) — the headline ones:
- IST timestamp fix (`backend/utils/dateUtils.js` `toIstParts`/`todayIST`) — attendance
  dates/times were silently computed in UTC before this, off by 5.5h
- Multi check-in/out per day for mobile attendance (`mobile_punch_events` table +
  rewritten `mobileAttendanceHandler`/`mobileCheckoutHandler`), matching the office
  machine's first-in/last-out convention
- `GET /apk/attendance-calendar` now accounts for weekly-offs/holidays/no-punch days
  instead of only returning days with an actual attendance_records row
- `broadcastHandler`'s announcements INSERT was silently broken (wrong column name) —
  fixed

### Mobile APK — now also has a signed release build

Through 2026-09-06 the APK was only ever built/tested as a debug build (`assembleDebug`,
signed with the Android auto-generated debug key — fine for adb-installing to a test
phone, **not distributable**: users would get an "unverified app" style warning and
could never receive a signed update later). A proper release signing identity now
exists:

- **Keystore**: `APK/mobile/android/edgefolio-release.keystore` — generated
  2026-09-06, RSA 2048, alias `edgefolio`, valid 10,000 days (until 2054-01-22).
  **Gitignored, never committed.** This file (plus the passwords in
  `APK/mobile/android/key.properties`, also gitignored) is the ONLY thing that can ever
  sign a future update that installs cleanly over this release for existing users —
  **back both up somewhere off this machine.** Losing them means every future release
  needs a fresh key, which means every existing install has to be uninstalled (losing
  local data/session) before it can take an update again. **Done** — the product owner
  has their own external backup, and a second copy (keystore + `key.properties` +
  the one-time `.keystore-credentials.txt` reference file) lives at
  `C:\Users\User\Documents\EdgeFolio-Keystore-Backup\` on this machine. The working
  copy's `.keystore-credentials.txt` (in `APK/mobile/android/`) has since been deleted
  now that both backups exist — `key.properties` (needed for `assembleRelease` to sign
  builds) and the keystore itself remain in place there.
- Signing wired into `APK/mobile/android/app/build.gradle` — `assembleRelease` picks up
  `key.properties` automatically if present; without it, a release build still
  configures (just comes out unsigned) so a fresh clone without the keystore doesn't
  break gradle sync.
- **First signed release**: versionCode 22 / versionName 1.0.12, built 2026-09-06.
  Verified with `apksigner verify` (exit 0) — signer cert
  `CN=EdgeFolio, OU=IoT Soft, O=IoT Soft, L=Jaipur, ST=Rajasthan, C=IN`, SHA-256
  fingerprint `d71f8207c305844b1f21a3062ec54505f5855ff81014e8c5531c59beb4161b4a`.
  Package/version confirmed via `aapt dump badging`. **Smoke-tested on a physical
  device 2026-09-06** — the test phone's debug build (different signing key) was
  uninstalled first (`adb uninstall`), the signed release APK installed clean
  (`adb install`, after the phone's own "Install via USB" developer-options toggle
  was enabled — first attempt failed with `INSTALL_FAILED_USER_RESTRICTED` until
  that was turned on), and a full login → face-capture → attendance-mark cycle
  confirmed working under the real release build, not just debug.
- Deployed to the marketing site: `VPS/marketing/downloads/EdgeFolio.apk`, SHA256
  `b2613759048705888ba5387043a83505778169361ce4125de246cda2b26bf353` (verified
  matching between local and VPS via `sha256sum`). New `GET /download/apk` route in
  `VPS/marketing/server.js` (mirrors the existing `/download`/`/download/portable`
  pattern) and a download button added to `/onboard`'s success screen. Sideloaded
  only — not on the Play Store, so first-time installers need "install from unknown
  sources" enabled, same as any sideloaded Android app.

---

## 6. Known environment gotchas (cost real time this session — read before repeating)

- **`/root/projects/pnpm-workspace.yaml` is a shared workspace root spanning many
  unrelated products on the VPS.** Running plain `pnpm install` inside
  `VPS/marketing/` triggers a workspace-wide lockfile check that fails on completely
  unrelated packages (e.g. EDGE's Electron deps, which shouldn't even be relevant to a
  Node.js Express marketing site). **Do not run `pnpm install --no-frozen-lockfile`
  there** — it risks rewriting the shared root lockfile. Instead, for small pure-JS
  dependency additions, build locally and upload a tarball of `node_modules` directly
  (`tar -czf ... node_modules`, `pscp`, extract over the old one). Only safe because none
  of `VPS/marketing`'s deps (`express`, `google-auth-library`, `dotenv`) have native
  bindings.
- **`dotenv.config()` with no `path` option resolves relative to `process.cwd()`, not the
  script's directory.** PM2's `exec cwd` for `edgefolio-marketing` is `/root`, not the
  marketing folder — cost a full debugging cycle when `GOOGLE_CLIENT_ID` silently never
  loaded. Always use `dotenv.config({ path: path.join(__dirname, '.env') })`.
- **The Bash tool's persistent working directory silently resets to the primary project
  root after any command that `cd`s outside it** (e.g. into the sibling `Billing at IOT
  soft` repo). Each such command needs `dangerouslyDisableSandbox: true`, and you must
  `cd` again within the *same* command if you need to run something else there —
  it will NOT persist to the next tool call.
- **Avast is running on the primary dev machine and intercepts TLS** (`curl` needs `-k`
  for local testing against `edgefolio.iotsoft.in` or `api.github.com`, otherwise you get
  a false "SSL certificate problem: unable to get local issuer certificate" — it's Avast's
  own MITM root cert, not a real problem with the target site).
- **The VPS's `plink`/`pscp` wrappers** (`D:\plink_git.bat`, `D:\pscp_git.bat`) have the
  root password embedded — never print their contents, never commit anything referencing
  them, don't cat them.
- **Heredocs (`cat > file << 'EOF'`) do not survive being passed through
  `plink -batch`** — the shell layers mangle them. Write the file locally and `pscp` it
  up instead.

---

## 7. Billing-platform deploy — no git on the VPS

`/var/www/billing-platform` on the VPS is **a plain deployed copy, not a git checkout**
(`git status` there returns "not a git repository"). To deploy a change:

1. Back up first: `cp -r /var/www/billing-platform/src /var/www/billing-platform/public /root/backups/billing-platform-<timestamp>/`
2. `pscp` the changed `src/**/*.js` files individually to matching paths under
   `/var/www/billing-platform/src/`
3. If `billing-client` (the React dashboard) changed: `npm run build` locally (its Vite
   config already outputs straight into `../billing-server/public/`), tar the `public/`
   dir, `pscp` it up, `rm -rf` + extract over the live `public/`
4. `node -c` every changed `.js` file on the VPS **before** reloading, to catch syntax
   errors before they take down a production process serving 16+ other products
5. `pm2 reload billing-platform` (graceful — not `restart`)
6. `curl localhost:3010/health` to confirm

The repo (`billing.git` on GitHub) should still be kept in sync via normal `git push`
for history/review purposes, even though the VPS deploy itself doesn't pull from it.

---

## 8. Outstanding / TODO

- [ ] **Pending: real end-to-end test by the product owner** on a genuinely clean
  machine (this doc was written specifically so that test, and any follow-up work, has
  full context). Update this section with results.
- [ ] Stray test license `EF-B700-9A58-5599-FDE2` ("Test QA Co") in production —
  owner said they'd clean it up via the billing dashboard, unconfirmed if done.
- [ ] AV false-positive submissions (Microsoft Defender + Avast) for the current
  installer hash — not yet submitted.
- [ ] Code-signing certificate — deliberately deferred (§3.3), revisit if revenue exists
  or AV blocking becomes a frequent support issue.
- [ ] `EDGE_TRIAL_MAX_EMPLOYEES` env var is now dead/unused on the VPS's
  `billing-platform/.env` — harmless to leave, but the code no longer reads it.
- [ ] Agent-code-to-Salesman reconciliation (commission attribution) — not built,
  intentionally out of scope; the `Salesman.salesmanCode` model exists if this becomes a
  priority.
- [ ] `electron-updater`'s GitHub Releases mechanism is dormant, not deleted. If a real
  release pipeline is ever set up (`electron-builder --publish always` against an actual
  tagged non-prerelease GitHub Release with `latest.yml` + installer assets attached),
  re-enable the two commented-out lines in `EDGE/electron/updater.js`.
