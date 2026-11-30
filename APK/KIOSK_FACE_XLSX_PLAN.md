# Excel export, face templates on device, kiosk phones, desktop-software card (cloud + app 1.0.46)

Owner request 2026-11-30. Builds on ATTENDANCE_RULES_PLAN.md and LEAVE_AND_LATE_PLAN.md.
PC-linked leave sync (open item in HANDOFF §0) is paused until this ships.

## Decisions (owner, 2026-11-30)
- D1 **Face templates never stay on our server.** In cloud mode the 192-number template lives only on
  the phone that enrolled it (employee phone or kiosk phone). The cloud keeps only an "enrolled"
  marker (empId, enrolledAt) so the HR re-capture approval rule still works. LAN/EDGE mode is
  unchanged (templates are on the company's own PC).
- D2 **Kiosk = admin pairs a shared phone; staff enrol their face on the kiosk itself.** Templates
  stay only on the kiosk phone. Kiosk identifies who is in front of it (1:N), liveness required.
- D3 Real **.xlsx** export in addition to CSV.
- D4 App-only companies see a card: "EdgeFolio for Windows — salary, PF, payslips, full HRMS".
  No pricing words anywhere.

## 1. Excel (.xlsx) export (cloud)
- Dependency `exceljs@4.4.0` in `VPS/cloud/package.json` (deploy must run `npm ci --omit=dev`).
- `GET /apk/reports/attendance/link?month=YYYY-MM&format=xlsx` → URL `.../api/v1/reports/attendance.xlsx?t=…`
  (same 10-minute token, payload format 'xlsx'). `csv` and `excel` (CSV+BOM) keep working unchanged.
- Workbook `attendance-YYYY-MM.xlsx`, sheets:
  1. **Summary** — one row per employee who is active or has any row in the month, sorted by name:
     Employee ID (text), Name, Department, Shift, Present, Incomplete, Absent, Leave, Holidays,
     Weekly offs, Net hours (number, 2 dp), Late days, Late minutes, Early-leave days, Early-leave minutes.
     Computed with `monthDays` + `summarize` (today = org today; future days omitted) with approved leave.
  2. **Daily** — same rows and columns as the CSV (one per employee-day), but typed: dates as text
     YYYY-MM-DD, times as text HH:MM, minutes/hours as numbers, Employee ID as text.
  3. **Leave** — approved leave in the month: Employee ID, Name, Type (company name of the type),
     From, To, Days.
- Header row bold, frozen; column widths set; company name + month in sheet Summary row 1 is NOT
  added (keep row 1 = headers so the sheet stays machine-readable).
- Response headers: `Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`,
  `Content-Disposition: attachment; filename="attendance-YYYY-MM.xlsx"`.
- Share the row-building with the CSV route (one function producing row objects), so both stay equal.

## 2. Face templates on device (cloud + app)
Cloud (`routes/apk.js`, `models.js`):
- `FaceProfile.embedding` no longer required; new enrolments store **no** embedding.
- `POST /faces/self-enroll` — body embedding optional and **ignored**; same approval rule
  (existing marker → needs approved re-capture). Response unchanged.
- `GET /faces/:empId/embedding` — **own empId only** (others 403, also for HR/owner). Legacy rows
  that still hold an embedding return it (migration); else 404 `{ ok:false, error:'NOT_ENROLLED' }`
  when no marker, or 404 `{ ok:false, error:'TEMPLATE_ON_DEVICE', message:'Face ID was set up on another phone. Ask HR to allow a re-capture.' }`
  when a marker exists without embedding.
- New `DELETE /faces/self/embedding` → `$unset embedding` on own row (marker stays). `{ removed:true }`.
- `scripts/purge-face-embeddings.js` — `$unset` every remaining embedding (all orgs), prints count.
  Run on the VPS **14 days after 1.0.46 is live** (old 1.0.45 phones still read theirs until then).
- Tests: enrol stores no embedding; embedding endpoint own-only; TEMPLATE_ON_DEVICE; DELETE; legacy read.

App (cloud mode only; LAN/EDGE mode unchanged):
- New `src/lib/faceStore.ts`: `getLocalTemplate(orgCode, empId)`, `saveLocalTemplate(...)`,
  `clearLocalTemplate(...)` using `@capacitor/preferences`, key `ef_face_<ORG>_<empId>`, value
  `{ embedding:number[], enrolledAt }`.
- Enrol (FaceEnrollPage): after POST self-enroll succeeds, save the template locally (cloud mode).
- Attendance (AttendancePage): cloud mode → local template first; if missing call GET embedding:
  got one (legacy) → save locally then `DELETE /faces/self/embedding` (ignore failure) and continue;
  TEMPLATE_ON_DEVICE → show the "set up on another phone" state with a button to send a re-capture
  request; NOT_ENROLLED → existing not-enrolled state.
- Logout keeps the template (same phone, same person). "Change company" clears templates of that org.
- Privacy policy text (`VPS/marketing/privacy-policy.html`): the signature is stored **on your phone
  (or on your company's shared attendance phone)**, or on your company's own PC when it uses
  EdgeFolio for Windows — **not on our servers**.

## 3. Kiosk phones (cloud + app)
Works for app-only and PC-linked companies (kiosk punches enter the normal punch stream, so they
reach EDGE through the existing punch sync).

Model `Kiosk` (tenant, add to TENANT_MODELS): `{ label, status: pending|active|revoked, pairCodeHash,
pairExpiresAt, deviceName, location:{lat,lon,accuracy}|null, pairedAt, lastSeenAt, createdBy }`.
Model `KioskEnrolment` (tenant): `{ kioskId, empId, enrolledAt }` unique (kioskId, empId) — marker only.

API (under `/api/v1/apk`):
Owner / HR (JWT):
- `POST /kiosks { label }` → `{ id, label, pairingCode (6 digits), expiresAt (10 min) }`. Max 10 kiosks
  not revoked per company.
- `GET /kiosks` → `[{ id, label, status, deviceName, pairedAt, lastSeenAt, enrolledCount }]`.
- `POST /kiosks/:id/new-code` → new pairing code for a pending kiosk.
- `DELETE /kiosks/:id` → status revoked (its token stops working).
Kiosk phone:
- `POST /kiosk/pair { orgCode, pairingCode, deviceName, location? }` (public; 5 wrong codes per org
  per 10 min → 429) → `{ kioskToken, kioskId, label, companyName, orgCode }`. Token = JWT HS256
  `{ purpose:'kiosk', orgId, kioskId }`, no expiry; every call checks the kiosk is active and updates
  lastSeenAt (at most once a minute). Revoked → 401 `KIOSK_REVOKED`.
- Header `X-Kiosk-Token: <token>` on all calls below.
- `GET /kiosk/roster` → active employees `[{ empId, empCode, name, department, enrolledHere }]`.
- `POST /kiosk/enroll-auth { empCode, password, forEmpId? }` → verifies that employee's own password
  (same rules as login, incl. temp password). If the credential holder is owner/HR, `forEmpId` may
  name another active employee (admin enrols staff without a login). → `{ empId, name, enrollToken }`
  (`enrollToken` JWT 5 min, purpose 'kiosk-enroll', kioskId, empId).
- `POST /kiosk/enrolled { enrollToken }` → upserts KioskEnrolment; audit `kiosk-face-enrolled`.
- `DELETE /kiosk/enrolled/:empId` → removes the marker (template deleted on the kiosk).
- `POST /kiosk/punch { empId, timestamp, similarity, liveness:'PASSED', clientRef }` → employee must be
  active and enrolled on this kiosk. Server decides direction: open shift (existing `openShift`) and
  its check-in is ≥ 2 min old → check-out; check-in < 2 min ago → `{ action:'none', alreadyMarked:true }`;
  else check-in. workType `office`, source `kiosk`, deviceId = kioskId, location = the kiosk's
  saved location (null if none). The `allowOfficeMobile` / work-assignment rules do NOT apply (it is
  an office device). → `{ action:'in'|'out'|'none', name, time, hoursWorked? }`. Duplicate clientRef → same
  answer with `duplicate:true`.
- `POST /kiosk/punch/batch { records:[...] }` (≤ 500, offline replay; same rules, dedupe by clientRef)
  → `{ synced, skipped, failed }`.
- Refactor: the check-out body of `POST /attendance/checkout` becomes `recordCheckOut(db, org, emp, at,
  { source, clientRef })` used by both.
- Watchers / live feed notify as for app punches.

App:
- **Admin → Company → Kiosk phones** (owner/HR, cloud mode): list, "Add kiosk" (label) → shows the
  6-digit code big + steps; revoke; new code.
- **Setup screen** (ServerSetupPage): link "Set up this phone as an attendance kiosk" → enter company
  code + pairing code → pairs (sends GPS if permission given) → kiosk mode.
- Kiosk mode = separate full-screen shell, no employee login. Stored in Preferences:
  `ef_kiosk = { kioskToken, kioskId, orgCode, companyName, label }`; templates `ef_kiosk_faces` =
  `{ [empId]: { embedding, name, enrolledAt } }`.
  - Main screen: company name, clock, big "Tap to mark attendance". Capture with liveness
    (`FaceLiveness.capture` without referenceEmbedding), then 1:N: best cosine similarity must pass
    `matchesFace` AND beat the second best by ≥ 0.08; else "Not sure who you are — try again".
  - Match → "Hello <name>" + result from server ("Checked in 09:02" / "Checked out 18:10 · 9.1 h" /
    "Already marked"); back to main screen after 4 s. Offline → queue (clientRef uuid) and show
    "Saved — will send when online"; replay with `/kiosk/punch/batch`.
  - "Enrol staff" (small button): employee code + password (or an admin's) → pick employee if admin →
    capture → save template locally → `POST /kiosk/enrolled`. Re-enrolling replaces the template.
    List of enrolled staff with "Remove".
  - "Exit kiosk mode" needs an owner/HR login (enroll-auth with an admin credential) → clears all
    kiosk data and templates.
  - `KIOSK_REVOKED` → wipe kiosk data + templates, back to setup.
- Keep screen awake while in kiosk mode if a plugin is already present; otherwise skip (no new
  native plugin in this release).

## 4. Desktop software card (app)
- App-only companies (cloud mode, `!fromPc` / not PC-linked) — owner/HR: card on Admin Company page
  and on the Payroll page: "Need salary, PF, ESI and payslips? **EdgeFolio for Windows** runs full
  HRMS and payroll on your office PC and connects to this app." Button "Get EdgeFolio for Windows"
  opens `https://edgefolio.iotsoft.in/` (site download section). No pricing words.

## 5. Release
- App 1.0.46 (versionCode 56). Cloud deploy installs exceljs (`pnpm install --prod --frozen-lockfile`, done by `D:\ef-deploy\deploy-cloud.sh`).
- Cloud tests stay green (`MONGOMS_VERSION=4.4.29 npm test`), new tests for xlsx (parse the buffer
  with exceljs, check sheet names and a summary row), face, kiosk.

## 6. As built (cloud)
Tests 70/70 (`test/kiosk.test.js` new: 6 tests incl. the xlsx workbook; `apk.test.js` face test rewritten).
- Files: `src/routes/kiosk.js` (new, mounted before apkRouter), `src/models.js` (Kiosk, KioskEnrolment; FaceProfile.embedding optional),
  `src/tenancy.js`, `src/routes/apk.js` (`recordCheckOut` extracted; `recordCheckIn` gains `skipGeofence`), `src/routes/owner.js`
  (`monthExport` shared by CSV and xlsx; CSV output unchanged), `src/cors.js` (allows `X-Kiosk-Token`), `scripts/purge-face-embeddings.js`.
- `POST /faces/self-enroll` also `$unset`s any old embedding of that employee.
- `enroll-auth` returns `{ empId, empCode, name, role, enrollToken }` — `role` is the role of whoever typed the login.
- Pair errors: wrong/expired code 400 `PAIRING_CODE_INVALID`; 5 wrong in 10 min 429 `RATE_LIMITED`. Max 10 kiosks → 409 `KIOSK_LIMIT`.
- Punch: `clientRef` required; stored as `kiosk:<kioskId>:<clientRef>`; timestamp more than 5 min in the future refused;
  not enrolled on this kiosk → 403 `NOT_ENROLLED_HERE`. Kiosk punches never fail on the geofence (location is recorded only).
- Batch replays oldest first and returns per-record `results` too.
- Revoke also deletes that kiosk's enrolment markers. `GET /kiosks` lists non-revoked kiosks.
- xlsx: Summary also counts approved leave; Daily times are HH:MM text; Employee ID columns use the text format `@`.
- Privacy policy text says templates are not on our servers — **deploy the marketing site only after
  `purge-face-embeddings.js --yes` has run** (until then legacy templates still exist).
- App review fixes (by the reviewer): kiosk result time shows the server's HH:MM (was parsed as a date → blank);
  kiosk enrolment refuses a face that already matches another enrolled person.

## 7. As built (app)
App 1.0.46 (versionCode 56). `tsc --noEmit` and `npm run build` pass; no native code added.
- Files: `lib/faceStore.ts`, `lib/kiosk.ts`, `components/DesktopCard.tsx`, `pages/admin/KioskPhonesPage.tsx` (route `/admin/kiosks`),
  `pages/kiosk/KioskPairPage.tsx`, `pages/kiosk/KioskPage.tsx` (home, enrol, enrolled staff, exit in one file);
  edited `App.tsx`, `lib/api.ts`, `AttendancePage`, `FaceEnrollPage`, `ServerSetupPage`, `CompanyPage`, `PayrollPage`.
- Cloud self-enrol sends `{}` (no embedding). "Change company" (`resetConnection`) clears that org's `ef_face_*` keys.
- Kiosk enrol: "My face" (employee code + password) or "Owner / HR enrols staff" (admin credential, then pick employee;
  second `enroll-auth` call with `forEmpId`).
- Assumption: `enroll-auth` response may include `role` (`owner`/`hr-admin`/`employee`). Exit-kiosk uses it; if absent the app
  probes by requesting `forEmpId` for another employee (success = admin). Cloud should return `role` to make this exact.
- Assumed error codes: `KIOSK_REVOKED` (wipes data), `REQUEST_OPEN` on `/faces/recapture-request`, `RATE_LIMITED` on pair (429).
- Kiosk keep-awake: best-effort `navigator.wakeLock` only (no plugin). Kiosk offline replay runs every 30 s, on app resume and after each punch.
- PC-linked flag is `linkedToPc` from `GET /company`; PayrollPage fetches it (cloud mode) to show the Windows card.
- xlsx button is shown first only in cloud mode; LAN keeps the old Excel/CSV pair.
