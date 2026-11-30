'use strict';
/**
 * /api/v1/apk/* — the same contract the Android app already uses with EDGE
 * (EDGE/backend/routes/apk.js + controllers/apkController.js). Request and response shapes are
 * copied from EDGE handler by handler; differences are deliberate and marked "CLOUD:".
 *
 * Phase 2 covers the core attendance flow. Later phases add work assignments admin, alert
 * subscriptions, broadcast, analytics, payroll views, payslips, leave, requests/visits/docs.
 */
const express = require('express');
const mongoose = require('mongoose');
const { forOrg } = require('../tenancy');
const { PROFILE_FIELDS } = require('../models');
const { resolveOrg, signToken, requireAuth, requireRole } = require('../auth');
const { sendOk, sendCode, httpError, codedError } = require('../lib/http');
const { verifySecret } = require('../lib/password');
const { toLocalParts, todayLocal, minutesOf, workedBetween } = require('../lib/time');
const { notifyEmployees } = require('../lib/notify');
const { suggestionsFor, FESTIVAL_YEARS } = require('../data/holidaySuggestions');
const { resolveShift, monthDays, summarize } = require('../lib/dayStatus');
const { loadShifts, serialize: serializeShift, parseShiftBody } = require('../lib/shifts');
const { leaveDatesFor } = require('../lib/leave');

const WORK_TYPES = ['office', 'tour', 'wfh'];
const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);   // async handler

// Distance in metres between two lat/lon points (haversine).
function metresBetween(a, b) {
  const R = 6371000, rad = (x) => (x * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

// CLOUD: geofence result is recorded on every punch (geofenceOk); enforced only when the org
// turns on settings.enforceGeofence (office punches outside every office radius are refused).
async function geofenceOk(db, org, location) {
  const offices = await db.Office.find({ lat: { $ne: null }, lng: { $ne: null } }).lean();
  if (!offices.length) return null;
  return offices.some((o) => metresBetween({ lat: o.lat, lon: o.lng }, location) <= (o.radiusM || org.settings.geofenceRadiusM));
}

async function activeAssignment(db, empId, date) {
  return db.WorkAssignment.findOne({ empId, fromDate: { $lte: date }, toDate: { $gte: date } })
    .sort({ createdAt: -1 }).lean();
}

/**
 * Push "X checked in/out" to everyone watching this employee (EDGE notifyWatchers). Fire-and-forget:
 * never delays or fails the punch. Only live punches notify — offline replays are old news.
 */
function notifyWatchers(db, emp, event, time, workType) {
  (async () => {
    const col = event === 'checkin' ? 'alertCheckin' : 'alertCheckout';
    const subs = await db.AlertSubscription.find({ watchedEmpId: emp.empId, [col]: true }, { watcherEmpId: 1 }).lean();
    if (!subs.length) return;
    const title = event === 'checkin' ? `${emp.name} checked in` : `${emp.name} checked out`;
    const body = workType ? `${time.slice(0, 5)} • ${String(workType).toUpperCase()}` : time.slice(0, 5);
    await notifyEmployees(db, subs.map((s) => s.watcherEmpId), {
      type: 'ATTENDANCE_ALERT', title, body, data: { empId: emp.empId, event, workType: workType || '', time },
    });
  })().catch(() => {});
}

function serializeDay(d) {
  return d ? { checkIn: d.checkIn, checkOut: d.checkOut, hoursWorked: d.hoursWorked, status: d.status } : null;
}

/**
 * Records one check-in for an employee (shared by POST /attendance and batch-sync).
 * Returns { alreadyMarked, checkedInAt?, eventId? }. Same punch-clock rules as EDGE: any number of
 * in/out cycles a day; the day row keeps the FIRST check-in and the LAST check-out.
 */
// A shift may cross midnight (e.g. 8 PM → 4 AM). The open check-in is the employee's latest punch
// if it is an "in" made within the last maxShiftHours (default 20) — regardless of calendar date.
// The whole shift belongs to its start date (workDate).
const maxShiftMs = (org) => Number(org?.settings?.maxShiftHours || 20) * 3600000;
async function openShift(db, org, empId, at) {
  const last = await db.Punch.findOne({ empId, at: { $lte: at } }).sort({ at: -1, _id: -1 }).lean();
  if (last?.eventType !== 'in' || at - new Date(last.at) > maxShiftMs(org)) return null;
  return { ...last, workDate: last.workDate || last.date };
}

async function recordCheckIn(db, org, emp, { workType, timestamp, similarity, liveness, location, deviceId, source, clientRef, skipGeofence = false }) {
  const parts = toLocalParts(timestamp, org.tzOffsetMin);
  if (!parts) throw httpError(400, 'timestamp is not a valid date');
  const { date, time } = parts;

  const at = new Date(timestamp);
  const open = await openShift(db, org, emp.empId, at);
  if (open) return { alreadyMarked: true, checkedInAt: open.time };

  const geo = location ? await geofenceOk(db, org, location) : null;
  // Phase 3: when the org enforces it, an office punch must be inside an office's radius.
  // A kiosk is an office device: its saved location is recorded, never used to refuse a punch.
  if (!skipGeofence && org.settings?.enforceGeofence && workType === 'office' && geo === false) {
    throw codedError(422, 'OUTSIDE_GEOFENCE', 'You are not at an office location. Move closer to the office and retry.');
  }
  const seq = await db.nextSeq('punch');
  const [punch] = await db.Punch.create([{
    seq,
    empId: emp.empId, eventType: 'in', at, date, time, workDate: date, workType,
    source, faceMatch: Number(similarity || 0), liveness: liveness || null,
    location: location ? { lat: location.lat, lon: location.lon, accuracy: location.accuracy ?? null } : undefined,
    geofenceOk: geo, deviceId: deviceId || null, clientRef: clientRef || null,
  }]);

  await db.AttendanceDay.updateOne(
    { empId: emp.empId, date },
    {
      $setOnInsert: { checkIn: time, checkInAt: at, status: 'present' },
      $set: { mode: `mobile-${workType}`, faceMatch: Number(similarity || 0), ...(location ? { location: { lat: location.lat, lon: location.lon, accuracy: location.accuracy ?? null } } : {}) },
    },
    { upsert: true },
  );
  // An offline punch replayed later can be EARLIER than the stored first check-in.
  await db.AttendanceDay.updateOne({ empId: emp.empId, date, checkIn: { $gt: time } }, { $set: { checkIn: time, checkInAt: at } });
  return { alreadyMarked: false, eventId: String(punch._id) };
}

/**
 * Records one check-out (shared by POST /attendance/checkout and the kiosk). Throws 404 without an
 * open check-in. Returns { time, hoursWorked, workType, workDate }.
 */
async function recordCheckOut(db, org, empId, at, { source, clientRef = null }) {
  const parts = toLocalParts(at, org.tzOffsetMin);
  if (!parts) throw httpError(400, 'timestamp is not a valid date');
  const { date, time } = parts;
  // CLOUD: the open check-in may be from yesterday evening (night shift) — not only "today".
  const last = await openShift(db, org, empId, at);
  if (!last) throw httpError(404, 'No open check-in found (within the last 20 hours)');
  const workDate = last.workDate;
  const day = await db.AttendanceDay.findOne({ empId, date: workDate }).lean();
  if (!day || !day.checkIn) throw httpError(404, 'No check-in found for this shift');

  await db.Punch.create({
    seq: await db.nextSeq('punch'),
    empId, eventType: 'out', at, date, time, workDate,
    workType: last.workType, source, clientRef,
  });
  // Last-out wins; an older replayed checkout never shortens the shift. Worked time is measured
  // between instants, so 20:00 → 04:00 is 8.00 h (not negative).
  const outAt = day.checkOutAt && new Date(day.checkOutAt) > at ? new Date(day.checkOutAt) : at;
  const inAt = day.checkInAt || last.at;
  const { hours: hoursWorked } = workedBetween(inAt, outAt);
  const outParts = toLocalParts(outAt, org.tzOffsetMin);
  await db.AttendanceDay.updateOne({ empId, date: workDate }, {
    $set: { checkOut: outParts.time, checkOutAt: outAt, checkInAt: inAt, hoursWorked, overnight: outParts.date !== workDate },
  });
  return { time, hoursWorked, workType: last.workType, workDate };
}

function apkRouter(config) {
  const r = express.Router();
  const auth = requireAuth(config);

  // ── No auth (org from X-Org-Code) ─────────────────────────────────────────
  r.get('/config', resolveOrg(), (req, res) => {
    const s = req.org.settings || {};
    sendOk(res, {
      min_apk_version: s.minApkVersion || '1.0.0',
      geofence_radius_m: Number(s.geofenceRadiusM || 200),
      offline_buffer_days: Number(s.offlineBufferDays || 7),
      company_name: req.org.name,                       // CLOUD: shown on the login screen
    });
  });

  r.get('/login-check', resolveOrg(), ah(async (req, res) => {
    const code = String(req.query.empCode || '').trim();
    if (!code) throw httpError(400, 'empCode is required');
    const db = forOrg(req.org._id);
    const emp = await db.Employee.findOne({ $or: [{ empCode: code }, { email: code.toLowerCase() }] })
      .collation({ locale: 'en', strength: 2 }).lean();
    if (!emp || emp.status !== 'active') return sendOk(res, { allowed: false, reason: 'EMPLOYEE_NOT_FOUND' });
    if (!emp.mobileLoginEnabled) return sendOk(res, { allowed: false, reason: 'LOGIN_BLOCKED' });
    return sendOk(res, { allowed: true, role: emp.appRole || 'employee' });
  }));

  r.get('/offices', resolveOrg(), ah(async (req, res) => {
    const db = forOrg(req.org._id);
    const offices = await db.Office.find({}).lean();
    if (!offices.length) return sendOk(res, [{ id: req.org.orgCode, label: req.org.name }]);
    return sendOk(res, offices.map((o) => ({ id: o.officeId, label: o.label, lat: o.lat, lng: o.lng, radiusM: o.radiusM })));
  }));

  r.post('/auth/login', resolveOrg(), ah(async (req, res) => {
    const { empCode, password } = req.body || {};
    if (!empCode || !password) throw httpError(400, 'empCode and password are required');
    const id = String(empCode).trim();
    const db = forOrg(req.org._id);
    const emp = await db.Employee.findOne({ $or: [{ empCode: id }, { email: id.toLowerCase() }] })
      .collation({ locale: 'en', strength: 2 }).lean();
    if (!emp || emp.status !== 'active') throw httpError(401, 'Invalid Employee ID or password');
    if (!emp.mobileLoginEnabled) return sendCode(res, 403, 'LOGIN_BLOCKED', 'Mobile access is disabled. Contact your HR.');
    if (!verifySecret(String(password), emp.tempPasswordHash || emp.passwordHash)) {
      throw httpError(401, 'Invalid Employee ID or password');
    }
    await db.AuditLog.create({ actor: emp.empId, action: 'login' });
    return sendOk(res, {
      token: signToken(config, req.org, emp),
      user: {
        empId: emp.empId, empCode: emp.empCode, name: emp.name, department: emp.department,
        designation: emp.designation, role: emp.appRole, isFieldEmployee: Boolean(emp.isFieldEmployee),
        passwordMustChange: Boolean(emp.passwordMustChange || emp.tempPasswordHash),
      },
    });
  }));

  // ── Everything below: logged-in employee of req.user.orgId ────────────────
  r.use(auth);

  r.patch('/fcm-token', ah(async (req, res) => {
    const { fcmToken } = req.body || {};
    if (!fcmToken) throw httpError(400, 'fcmToken is required');
    await forOrg(req.user.orgId).Employee.updateOne({ empId: req.user.empId }, { $set: { fcmToken } });
    sendOk(res, { registered: true });
  }));

  r.get('/today-status', ah(async (req, res) => {
    const db = forOrg(req.user.orgId);
    const today = todayLocal(req.org.tzOffsetMin);
    const open = await openShift(db, req.org, req.user.empId, new Date());
    const workDate = open ? open.workDate : today;            // night shift started yesterday → that day
    const [day, assignment] = await Promise.all([
      db.AttendanceDay.findOne({ empId: req.user.empId, date: workDate }).lean(),
      activeAssignment(db, req.user.empId, today),
    ]);
    const todayAttendance = day ? { ...serializeDay(day), currentlyWorking: Boolean(open), workDate } : null;
    if (!assignment) return sendOk(res, { workType: 'office', assignment: null, todayAttendance });
    return sendOk(res, {
      workType: assignment.workType,
      assignment: { id: String(assignment._id), fromDate: assignment.fromDate, toDate: assignment.toDate, notes: assignment.notes || null },
      todayAttendance,
    });
  }));

  r.post('/attendance', ah(async (req, res) => {
    const { empId, workType, timestamp, similarity, liveness, location, deviceId, clientRef } = req.body || {};
    if (!empId || !workType || !timestamp || !liveness || !location) {
      throw httpError(400, 'empId, workType, timestamp, liveness, location are required');
    }
    // CLOUD: the employee comes from the token; a body empId for someone else is refused.
    if (String(empId) !== String(req.user.empId)) throw httpError(403, 'You can only mark your own attendance');
    if (!WORK_TYPES.includes(workType) || (workType === 'office' && !req.org.settings.allowOfficeMobile)) {
      return sendCode(res, 403, 'MOBILE_BLOCKED', 'Mobile attendance not enabled for today. Please use the office attendance system.');
    }
    if (location.lat == null || location.lon == null) throw httpError(400, 'location.lat and lon are required');
    if ((location.accuracy || 0) > 100) {
      return sendCode(res, 422, 'LOCATION_ACCURACY', 'GPS accuracy too low. Move to open area and retry.');
    }
    if (liveness !== 'PASSED') throw httpError(422, 'Liveness check did not pass');

    const db = forOrg(req.user.orgId);
    const emp = await db.Employee.findOne({ empId: req.user.empId, status: 'active' }).lean();
    if (!emp) throw httpError(404, 'Employee not found');
    if (req.org.settings.requireWorkAssignment && workType !== 'office') {
      const parts = toLocalParts(timestamp, req.org.tzOffsetMin);
      const a = parts && await activeAssignment(db, emp.empId, parts.date);
      if (!a || a.workType !== workType) {
        return sendCode(res, 403, 'MOBILE_BLOCKED', 'Mobile attendance not enabled for today. Please use the office attendance system.');
      }
    }
    const out = await recordCheckIn(db, req.org, emp, { workType, timestamp, similarity, liveness, location, deviceId, source: 'app', clientRef });
    if (!out.alreadyMarked) notifyWatchers(db, emp, 'checkin', toLocalParts(timestamp, req.org.tzOffsetMin).time, workType);
    sendOk(res, out);
  }));

  r.post('/attendance/checkout', ah(async (req, res) => {
    const { timestamp } = req.body || {};
    if (!timestamp) throw httpError(400, 'timestamp is required');
    const parts = toLocalParts(timestamp, req.org.tzOffsetMin);
    if (!parts) throw httpError(400, 'timestamp is not a valid date');
    const db = forOrg(req.user.orgId);

    const out = await recordCheckOut(db, req.org, req.user.empId, new Date(timestamp), { source: 'app', clientRef: req.body.clientRef || null });
    const me = await db.Employee.findOne({ empId: req.user.empId }, { empId: 1, name: 1 }).lean();
    if (me) notifyWatchers(db, me, 'checkout', out.time, out.workType);
    sendOk(res, { alreadyCheckedOut: false, checkedOutAt: out.time, hoursWorked: out.hoursWorked });
  }));

  // Offline buffer upload. CLOUD: records are always the caller's own; duplicates (same clientRef or
  // same instant) are skipped, so a phone can safely re-send its whole queue.
  r.post('/attendance/batch-sync', ah(async (req, res) => {
    const records = req.body?.records;
    if (!Array.isArray(records) || !records.length) throw httpError(400, 'records array is required');
    if (records.length > 500) throw httpError(400, 'At most 500 records per batch');
    const db = forOrg(req.user.orgId);
    const emp = await db.Employee.findOne({ empId: req.user.empId, status: 'active' }).lean();
    if (!emp) throw httpError(404, 'Employee not found');
    let synced = 0, skipped = 0, failed = 0;
    for (const rec of records) {
      try {
        if ((rec.empId && String(rec.empId) !== String(req.user.empId)) || !rec.timestamp || !WORK_TYPES.includes(rec.workType)) { failed++; continue; }
        const clientRef = rec.clientRef || `${req.user.empId}|in|${new Date(rec.timestamp).toISOString()}`;
        if (await db.Punch.exists({ clientRef })) { skipped++; continue; }
        const out = await recordCheckIn(db, req.org, emp, { ...rec, source: 'app-offline', clientRef });
        if (out.alreadyMarked) skipped++; else synced++;
      } catch (e) {
        if (e && e.code === 11000) skipped++; else failed++;
      }
    }
    sendOk(res, { synced, skipped, failed });
  }));

  r.get('/live-feed', requireRole('hr-admin', 'owner'), ah(async (req, res) => {
    const db = forOrg(req.user.orgId);
    const today = todayLocal(req.org.tzOffsetMin);
    const [total, days, emps] = await Promise.all([
      db.Employee.countDocuments({ status: 'active' }),
      db.AttendanceDay.find({ date: today }).sort({ checkIn: -1 }).lean(),
      db.Employee.find({}, { empId: 1, empCode: 1, name: 1, department: 1, designation: 1 }).lean(),
    ]);
    const byId = new Map(emps.map((e) => [e.empId, e]));
    const nowMin = minutesOf(toLocalParts(new Date(), req.org.tzOffsetMin).time);
    const feed = days.filter((d) => byId.has(d.empId)).map((d) => {
      const e = byId.get(d.empId);
      const end = d.checkOut ? minutesOf(d.checkOut) : nowMin;
      const hours = d.checkIn ? Math.max(0, (end - minutesOf(d.checkIn)) / 60) : 0;
      return {
        empId: d.empId, empCode: e.empCode, name: e.name, dept: e.department, designation: e.designation,
        workType: d.mode || 'office', checkinTime: d.checkIn || null, checkoutTime: d.checkOut || null,
        hoursWorked: Math.round(hours * 10) / 10, status: d.status,
      };
    });
    const present = feed.length;
    sendOk(res, {
      summary: {
        totalEmployees: total, present,
        onTour: feed.filter((x) => x.workType === 'mobile-tour').length,
        wfh: feed.filter((x) => x.workType === 'mobile-wfh').length,
        absent: Math.max(0, total - present),
      },
      feed,
    }, { date: today });
  }));

  // ── Faces (192-number embeddings only, never photos) ──────────────────────
  // Re-capture guard: first enrollment is free; changing an existing Face ID needs an HR/owner
  // approval (valid 24 h, one use) so nobody can swap in someone else's face and punch for them.
  const RECAPTURE_TTL_MS = 24 * 60 * 60 * 1000;
  const activeApproval = (db, empId) =>
    db.FaceRecaptureRequest.findOne({ empId, status: 'approved', expiresAt: { $gt: new Date() } }).sort({ decidedAt: -1 });
  const serializeRecapture = (r) => r && {
    id: String(r._id),
    status: r.status === 'approved' && r.expiresAt && r.expiresAt <= new Date() ? 'expired' : r.status,
    reason: r.reason || null, requestedAt: r.requestedAt, decidedAt: r.decidedAt || null, expiresAt: r.expiresAt || null,
  };
  async function pushToEmployees(db, filter, title, body, data) {
    const rows = await db.Employee.find({ ...filter, status: 'active' }, { empId: 1 }).lean();
    const { type, ...rest } = data;
    await notifyEmployees(db, rows.map((r) => r.empId), { type, title, body, data: rest });
  }

  r.get('/faces/self-enroll', ah(async (req, res) => {
    const db = forOrg(req.user.orgId);
    const [row, latest, approval] = await Promise.all([
      db.FaceProfile.findOne({ empId: req.user.empId }).lean(),
      db.FaceRecaptureRequest.findOne({ empId: req.user.empId }).sort({ requestedAt: -1 }).lean(),
      activeApproval(db, req.user.empId).lean(),
    ]);
    sendOk(res, {
      enrolled: Boolean(row), enrolledAt: row ? row.enrolledAt : null,
      recapture: serializeRecapture(latest) || null,
      canEnroll: !row || Boolean(approval),
    });
  }));

  // The face template stays on the phone (KIOSK_FACE_XLSX_PLAN.md D1): an embedding in the body
  // (older app versions send one) is ignored; only the "enrolled" marker is saved.
  r.post('/faces/self-enroll', ah(async (req, res) => {
    const db = forOrg(req.user.orgId);
    const existing = await db.FaceProfile.exists({ empId: req.user.empId });
    let approval = null;
    if (existing) {
      approval = await activeApproval(db, req.user.empId).lean();
      if (!approval) {
        return sendCode(res, 403, 'RECAPTURE_NOT_APPROVED', 'Re-capturing Face ID needs approval from HR. Send a request from the Face ID screen.');
      }
    }
    const enrolledAt = new Date();
    await db.FaceProfile.updateOne({ empId: req.user.empId }, { $set: { enrolledAt }, $unset: { embedding: 1 } }, { upsert: true });
    if (approval) await db.FaceRecaptureRequest.updateOne({ _id: approval._id }, { $set: { status: 'used' } });
    await db.AuditLog.create({ actor: req.user.empId, action: existing ? 'face-recaptured' : 'face-enrolled', detail: approval ? { requestId: String(approval._id) } : null });
    sendOk(res, { empId: req.user.empId, saved: true, embeddingEnrolledAt: enrolledAt });
  }));

  r.post('/faces/recapture-request', ah(async (req, res) => {
    const db = forOrg(req.user.orgId);
    if (!(await db.FaceProfile.exists({ empId: req.user.empId }))) {
      return sendCode(res, 400, 'NOT_ENROLLED', 'Face ID is not set up yet — set it up directly.');
    }
    const open = await db.FaceRecaptureRequest.exists({
      empId: req.user.empId,
      $or: [{ status: 'pending' }, { status: 'approved', expiresAt: { $gt: new Date() } }],
    });
    if (open) return sendCode(res, 409, 'REQUEST_OPEN', 'A request is already open.');
    const reason = req.body?.reason ? String(req.body.reason).trim().slice(0, 300) || null : null;
    const r0 = await db.FaceRecaptureRequest.create({ empId: req.user.empId, reason });
    const me = await db.Employee.findOne({ empId: req.user.empId }, { name: 1, empCode: 1 }).lean();
    pushToEmployees(db, { appRole: { $in: ['hr-admin', 'owner'] } }, 'Face ID re-capture request',
      `${me?.name || 'An employee'} (${me?.empCode || req.user.empId}) wants to re-capture Face ID`,
      { type: 'FACE_RECAPTURE_REQUEST', requestId: String(r0._id) }).catch(() => {});
    sendOk(res, { id: String(r0._id), status: 'pending', requestedAt: r0.requestedAt });
  }));

  r.get('/faces/recapture-requests', requireRole('hr-admin', 'owner'), ah(async (req, res) => {
    const db = forOrg(req.user.orgId);
    const rows = await db.FaceRecaptureRequest.find({ status: 'pending' }).sort({ requestedAt: 1 }).lean();
    const emps = await db.Employee.find({ empId: { $in: rows.map((x) => x.empId) } }, { empId: 1, empCode: 1, name: 1, department: 1 }).lean();
    const byId = new Map(emps.map((e) => [e.empId, e]));
    sendOk(res, rows.filter((x) => byId.has(x.empId)).map((x) => {
      const e = byId.get(x.empId);
      return { id: String(x._id), empId: e.empId, empCode: e.empCode, name: e.name, dept: e.department || null, reason: x.reason || null, requestedAt: x.requestedAt };
    }));
  }));

  for (const action of ['approve', 'reject']) {
    r.post(`/faces/recapture-requests/:id/${action}`, requireRole('hr-admin', 'owner'), ah(async (req, res) => {
      const id = String(req.params.id);
      if (!/^[a-f0-9]{24}$/i.test(id)) throw httpError(404, 'Request not found');
      const db = forOrg(req.user.orgId);
      const now = new Date();
      const $set = action === 'approve'
        ? { status: 'approved', decidedAt: now, decidedBy: req.user.empCode || req.user.empId, expiresAt: new Date(now.getTime() + RECAPTURE_TTL_MS) }
        : { status: 'rejected', decidedAt: now, decidedBy: req.user.empCode || req.user.empId };
      const doc = await db.FaceRecaptureRequest.findOneAndUpdate({ _id: id, status: 'pending' }, { $set }, { new: true }).lean();
      if (!doc) throw httpError(404, 'Request not found');
      await db.AuditLog.create({ actor: req.user.empId, action: `face-recapture-${action}d`, detail: { requestId: id, empId: doc.empId } });
      pushToEmployees(db, { empId: doc.empId },
        action === 'approve' ? 'Face ID re-capture approved' : 'Face ID re-capture declined',
        action === 'approve' ? 'Open Profile → Face ID within 24 hours to re-capture.' : 'Contact HR if you still need to change it.',
        { type: 'FACE_RECAPTURE_DECISION', status: doc.status }).catch(() => {});
      sendOk(res, { id, status: doc.status, ...(doc.expiresAt ? { expiresAt: doc.expiresAt } : {}) });
    }));
  }

  // Own template only, and only while a legacy row still holds one (the app then keeps it on the
  // phone and calls DELETE /faces/self/embedding). Nobody can read another person's template.
  r.get('/faces/:empId/embedding', ah(async (req, res) => {
    const { empId } = req.params;
    if (empId !== req.user.empId) throw httpError(403, 'Not allowed to read another employee\'s face template');
    const db = forOrg(req.user.orgId);
    if (!(await db.Employee.exists({ empId }))) throw httpError(404, 'Employee not found');
    const row = await db.FaceProfile.findOne({ empId }).lean();
    if (!row) return res.status(404).json({ ok: false, error: 'NOT_ENROLLED' });
    if (!Array.isArray(row.embedding) || !row.embedding.length) {
      return res.status(404).json({ ok: false, error: 'TEMPLATE_ON_DEVICE', message: 'Face ID was set up on another phone. Ask HR to allow a re-capture.' });
    }
    sendOk(res, { empId, embedding: row.embedding, updatedAt: row.enrolledAt });
  }));

  r.delete('/faces/self/embedding', ah(async (req, res) => {
    const db = forOrg(req.user.orgId);
    const r0 = await db.FaceProfile.updateOne({ empId: req.user.empId }, { $unset: { embedding: 1 } });
    if (r0.modifiedCount) await db.AuditLog.create({ actor: req.user.empId, action: 'face-template-moved-to-phone', detail: null });
    sendOk(res, { removed: true });
  }));

  // ── Employees (HR) ────────────────────────────────────────────────────────
  r.get('/employees', requireRole('hr-admin', 'owner'), ah(async (req, res) => {
    const db = forOrg(req.user.orgId);
    const [emps, faces] = await Promise.all([
      db.Employee.find({ status: 'active' }).sort({ name: 1 }).lean(),
      db.FaceProfile.find({}, { empId: 1 }).lean(),
    ]);
    const enrolled = new Set(faces.map((f) => f.empId));
    sendOk(res, emps.map((e) => ({
      id: e.empId, empCode: e.empCode, name: e.name, department: e.department, designation: e.designation,
      appRole: e.appRole, mobileLoginEnabled: e.mobileLoginEnabled ? 1 : 0, shiftId: e.shiftId || null,
      enrollmentStatus: enrolled.has(e.empId) ? 'complete' : 'pending',
    })));
  }));

  // ── Own profile ───────────────────────────────────────────────────────────
  r.get('/profile', ah(async (req, res) => {
    const emp = await forOrg(req.user.orgId).Employee.findOne({ empId: req.user.empId }).lean();
    if (!emp) throw httpError(404, 'Employee not found');
    sendOk(res, Object.fromEntries(PROFILE_FIELDS.map((f) => [f, emp.profile?.[f] ?? null])));
  }));

  r.patch('/profile', ah(async (req, res) => {
    const body = req.body || {};
    const $set = {};
    for (const f of PROFILE_FIELDS) {
      if (f in body) $set[`profile.${f}`] = body[f] == null || body[f] === '' ? null : String(body[f]).slice(0, 300);
    }
    if (!Object.keys($set).length) throw httpError(400, 'No profile fields to update');
    const db = forOrg(req.user.orgId);
    await db.Employee.updateOne({ empId: req.user.empId }, { $set });
    const emp = await db.Employee.findOne({ empId: req.user.empId }).lean();
    sendOk(res, Object.fromEntries(PROFILE_FIELDS.map((f) => [f, emp.profile?.[f] ?? null])));
  }));

  // ── Own attendance history / calendar ─────────────────────────────────────
  r.get('/attendance-history', ah(async (req, res) => {
    const rows = await forOrg(req.user.orgId).AttendanceDay.aggregate([
      { $match: { empId: req.user.empId, status: 'present' } },
      { $group: { _id: { $substrBytes: ['$date', 0, 7] }, present: { $sum: 1 } } },
      { $sort: { _id: -1 } }, { $limit: 6 },
    ]);
    sendOk(res, rows.map((x) => ({ month: x._id, present: x.present })));
  }));

  // ── Monthly calendar: per-day status + net hours + summary (ATTENDANCE_RULES_PLAN.md §2, §3, §6) ──
  r.get('/attendance-calendar', ah(async (req, res) => {
    const tz = req.org.tzOffsetMin ?? 330;
    const today = todayLocal(tz);
    const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(req.query.month || '') ? req.query.month : today.slice(0, 7);
    const db = forOrg(req.user.orgId);
    let empId = req.user.empId;
    if (req.query.empId && String(req.query.empId) !== req.user.empId) {
      if (!['hr-admin', 'owner'].includes(req.user.role)) throw httpError(403, 'Only HR or the owner can view another employee');
      empId = String(req.query.empId);
    }
    const emp = await db.Employee.findOne({ empId }).lean();
    if (!emp) throw httpError(404, 'Employee not found');
    const [shifts, recs, holidays, leaveByDate] = await Promise.all([
      loadShifts(db, req.org),
      db.AttendanceDay.find({ empId, date: { $regex: `^${month}-` } }).lean(),
      db.Holiday.find({ date: { $regex: `^${month}-` } }).lean(),
      leaveDatesFor(db, empId, `${month}-01`, `${month}-31`),
    ]);
    const shift = resolveShift(shifts, emp);
    const days = monthDays({ month, recs, shift, holidays, tz, today, leaveByDate });
    const out = days.map((d) => ({ ...d, hoursWorked: d.netHours }));   // checkIn/checkOut/hoursWorked/leaveType kept for older apps
    const { id, name, start, end, breakStart, breakEnd, breakPaid, weeklyOff } = shift;
    sendOk(res, out, { month, shift: { id, name, start, end, breakStart: breakStart || null, breakEnd: breakEnd || null, breakPaid: Boolean(breakPaid), weeklyOff }, summary: summarize(days) });
  }));

  // ── Shifts ──
  const notShiftOnPc = (req) => { if (req.org.edgeMachineId) throw codedError(409, 'MANAGED_IN_EDGE', 'Shifts and holidays for this company are managed in EdgeFolio on the office PC.'); };
  // Active employees on a shift; the default shift also covers people with no (or a deleted) shift.
  const countOnShift = (db, shifts, s) => db.Employee.countDocuments(s.isDefault
    ? { status: 'active', $or: [{ shiftId: null }, { shiftId: s.id }, { shiftId: { $nin: shifts.map((x) => x.id) } }] }
    : { status: 'active', shiftId: s.id });
  const shiftWithCount = async (db, org, id) => {
    const shifts = await loadShifts(db, org);
    const s = shifts.find((x) => x.id === id);
    return serializeShift(s, await countOnShift(db, shifts, s));
  };
  const shiftOr404 = async (db, org, id) => {
    if (!mongoose.isValidObjectId(id)) throw httpError(404, 'Shift not found');
    const s = (await loadShifts(db, org)).find((x) => x.id === String(id));
    if (!s) throw httpError(404, 'Shift not found');
    return s;
  };

  r.get('/shifts', ah(async (req, res) => {
    const db = forOrg(req.user.orgId);
    const shifts = await loadShifts(db, req.org);
    sendOk(res, await Promise.all(shifts.map(async (s) => serializeShift(s, await countOnShift(db, shifts, s)))));
  }));

  r.post('/shifts', requireRole('hr-admin', 'owner'), ah(async (req, res) => {
    notShiftOnPc(req);
    const db = forOrg(req.user.orgId);
    const doc = parseShiftBody(req.body || {}, { partial: false });
    await loadShifts(db, req.org);   // make sure the default exists before deciding on isDefault
    if (doc.isDefault) await db.Shift.updateMany({ isDefault: true }, { $set: { isDefault: false } });
    else doc.isDefault = false;
    const made = await db.Shift.create(doc);
    sendOk(res, await shiftWithCount(db, req.org, String(made._id)));
  }));

  r.patch('/shifts/:id', requireRole('hr-admin', 'owner'), ah(async (req, res) => {
    notShiftOnPc(req);
    const db = forOrg(req.user.orgId);
    const s = await shiftOr404(db, req.org, req.params.id);
    const $set = parseShiftBody(req.body || {}, { partial: true });
    if (!Object.keys($set).length) throw httpError(400, 'Nothing to change');
    if (($set.start || s.start) === ($set.end || s.end)) throw httpError(400, 'start and end cannot be the same');
    if ($set.isDefault === false && s.isDefault) throw codedError(409, 'SHIFT_DEFAULT', 'Make another shift the default instead.');
    if ($set.isDefault === true && !s.isDefault) await db.Shift.updateMany({ isDefault: true }, { $set: { isDefault: false } });
    await db.Shift.updateOne({ _id: s.id }, { $set });
    sendOk(res, await shiftWithCount(db, req.org, s.id));
  }));

  r.delete('/shifts/:id', requireRole('hr-admin', 'owner'), ah(async (req, res) => {
    notShiftOnPc(req);
    const db = forOrg(req.user.orgId);
    const s = await shiftOr404(db, req.org, req.params.id);
    if (s.isDefault) throw codedError(409, 'SHIFT_DEFAULT', 'The default shift cannot be deleted. Make another shift the default first.');
    if (await db.Employee.countDocuments({ shiftId: s.id })) throw codedError(409, 'SHIFT_IN_USE', 'Employees are assigned to this shift. Move them to another shift first.');
    await db.Shift.deleteOne({ _id: s.id });
    sendOk(res, { deleted: true });
  }));

  // ── Holidays (GET is also served at /api/v1/holidays) ──
  const DATE_OK = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || '') && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;
  r.get('/holidays', ah(async (req, res) => {
    const year = /^\d{4}$/.test(String(req.query.year || '')) ? String(req.query.year) : String(new Date().getFullYear());
    const rows = await forOrg(req.user.orgId).Holiday.find({ date: { $regex: `^${year}-` } }).sort({ date: 1 }).lean();
    sendOk(res, rows.map((h) => ({ id: String(h._id), date: h.date, name: h.name || '' })));
  }));

  // Suggested Indian public holidays for a year (src/data/holidaySuggestions.js). `added` marks the
  // ones the company already has on that date; the admin chooses what to add.
  r.get('/holidays/suggestions', requireRole('hr-admin', 'owner'), ah(async (req, res) => {
    const year = /^\d{4}$/.test(String(req.query.year || '')) ? Number(req.query.year) : new Date().getFullYear();
    const have = new Set((await forOrg(req.user.orgId).Holiday.find({ date: { $regex: `^${year}-` } }, { date: 1 }).lean()).map((h) => h.date));
    const list = suggestionsFor(year).map((h) => ({ ...h, added: have.has(h.date) }));
    sendOk(res, list, { year, country: 'IN', festivalDatesKnown: FESTIVAL_YEARS.includes(year) });
  }));

  r.post('/holidays', requireRole('hr-admin', 'owner'), ah(async (req, res) => {
    notShiftOnPc(req);
    const b = req.body || {};
    const name = String(b.name ?? '').trim().slice(0, 120);
    if (!DATE_OK(b.date)) throw httpError(400, 'date must be a valid YYYY-MM-DD');
    if (!name) throw httpError(400, 'Holiday name is required');
    try {
      const h = await forOrg(req.user.orgId).Holiday.create({ date: b.date, name });
      sendOk(res, { id: String(h._id), date: h.date, name: h.name });
    } catch (e) {
      if (e.code === 11000) throw codedError(409, 'HOLIDAY_EXISTS', 'There is already a holiday on that date.');
      throw e;
    }
  }));

  r.delete('/holidays/:id', requireRole('hr-admin', 'owner'), ah(async (req, res) => {
    notShiftOnPc(req);
    if (!mongoose.isValidObjectId(req.params.id)) throw httpError(404, 'Holiday not found');
    const del = await forOrg(req.user.orgId).Holiday.deleteOne({ _id: req.params.id });
    if (!del.deletedCount) throw httpError(404, 'Holiday not found');
    sendOk(res, { deleted: true });
  }));

  // ── Work assignments (tour / WFH) — EDGE getWorkAssignmentsHandler & co. ──
  // CLOUD: the owner may create/delete too — an app-only company often has no separate HR admin.
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  r.get('/work-assignments', requireRole('hr-admin', 'owner'), ah(async (req, res) => {
    const db = forOrg(req.user.orgId);
    const date = DATE_RE.test(req.query.date || '') ? req.query.date : todayLocal(req.org.tzOffsetMin);
    const q = { fromDate: { $lte: date }, toDate: { $gte: date } };
    if (req.query.empId) q.empId = String(req.query.empId);
    const [rows, emps] = await Promise.all([
      db.WorkAssignment.find(q).lean(),
      db.Employee.find({}, { empId: 1, empCode: 1, name: 1, department: 1 }).lean(),
    ]);
    const byId = new Map(emps.map((e) => [e.empId, e]));
    const out = rows.filter((a) => byId.has(a.empId)).map((a) => {
      const e = byId.get(a.empId);
      return {
        id: String(a._id),
        employee: { id: e.empId, name: e.name, empCode: e.empCode, dept: e.department || null },
        workType: a.workType, fromDate: a.fromDate, toDate: a.toDate,
        notes: a.notes || null, createdBy: a.createdBy || null,
      };
    }).sort((x, y) => x.employee.name.localeCompare(y.employee.name));
    sendOk(res, out, { date });
  }));

  r.post('/work-assignments', requireRole('hr-admin', 'owner'), ah(async (req, res) => {
    const { employeeId, workType, fromDate, toDate, notes } = req.body || {};
    if (!employeeId || !workType || !fromDate || !toDate) {
      throw httpError(400, 'employeeId, workType, fromDate, toDate are required');
    }
    if (!['tour', 'wfh'].includes(workType)) throw httpError(400, 'workType must be "tour" or "wfh"');
    if (!DATE_RE.test(fromDate) || !DATE_RE.test(toDate)) throw httpError(400, 'Dates must be YYYY-MM-DD');
    if (fromDate > toDate) throw httpError(400, 'fromDate must be on or before toDate');
    const db = forOrg(req.user.orgId);
    if (!(await db.Employee.exists({ empId: String(employeeId), status: 'active' }))) throw httpError(404, 'Employee not found');
    const a = await db.WorkAssignment.create({
      empId: String(employeeId), workType, fromDate, toDate,
      notes: notes ? String(notes).slice(0, 500) : null, createdBy: req.user.empCode || req.user.empId,
    });
    await db.AuditLog.create({ actor: req.user.empId, action: 'work-assignment-created', detail: { id: String(a._id), employeeId, workType, fromDate, toDate } });
    sendOk(res, { id: String(a._id), employeeId: String(employeeId), workType, fromDate, toDate });
  }));

  r.delete('/work-assignments/:id', requireRole('hr-admin', 'owner'), ah(async (req, res) => {
    const db = forOrg(req.user.orgId);
    const id = String(req.params.id);
    if (!/^[a-f0-9]{24}$/i.test(id)) throw httpError(404, 'Work assignment not found');
    const del = await db.WorkAssignment.deleteOne({ _id: id });
    if (!del.deletedCount) throw httpError(404, 'Work assignment not found');
    await db.AuditLog.create({ actor: req.user.empId, action: 'work-assignment-deleted', detail: { id } });
    sendOk(res, { deleted: true });
  }));

  // ── Alert subscriptions — EDGE get/create/deleteAlertSubscriptionHandler ──
  r.get('/alert-subscriptions', requireRole('hr-admin', 'owner'), ah(async (req, res) => {
    const db = forOrg(req.user.orgId);
    const subs = await db.AlertSubscription.find({ watcherEmpId: req.user.empId }).lean();
    const emps = await db.Employee.find({ empId: { $in: subs.map((s) => s.watchedEmpId) } },
      { empId: 1, empCode: 1, name: 1, department: 1 }).lean();
    const byId = new Map(emps.map((e) => [e.empId, e]));
    sendOk(res, subs.filter((s) => byId.has(s.watchedEmpId)).map((s) => {
      const e = byId.get(s.watchedEmpId);
      return {
        id: String(s._id),
        watched: { id: e.empId, name: e.name, empCode: e.empCode, dept: e.department || null },
        alertCheckin: Boolean(s.alertCheckin), alertCheckout: Boolean(s.alertCheckout),
      };
    }).sort((x, y) => x.watched.name.localeCompare(y.watched.name)));
  }));

  r.post('/alert-subscriptions', requireRole('hr-admin', 'owner'), ah(async (req, res) => {
    const { watchedEmpId, alertCheckin = true, alertCheckout = true } = req.body || {};
    if (!watchedEmpId) throw httpError(400, 'watchedEmpId is required');
    const db = forOrg(req.user.orgId);
    if (!(await db.Employee.exists({ empId: String(watchedEmpId) }))) throw httpError(404, 'Employee not found');
    // Same pair again = update (EDGE uses INSERT OR REPLACE).
    const s = await db.AlertSubscription.findOneAndUpdate(
      { watcherEmpId: req.user.empId, watchedEmpId: String(watchedEmpId) },
      { $set: { alertCheckin: Boolean(alertCheckin), alertCheckout: Boolean(alertCheckout) } },
      { upsert: true, new: true },
    );
    sendOk(res, { id: String(s._id), watchedEmpId: String(watchedEmpId), alertCheckin: Boolean(alertCheckin), alertCheckout: Boolean(alertCheckout) });
  }));

  r.delete('/alert-subscriptions/:id', requireRole('hr-admin', 'owner'), ah(async (req, res) => {
    const id = String(req.params.id);
    if (!/^[a-f0-9]{24}$/i.test(id)) throw httpError(404, 'Subscription not found');
    const del = await forOrg(req.user.orgId).AlertSubscription.deleteOne({ _id: id, watcherEmpId: req.user.empId });
    if (!del.deletedCount) throw httpError(404, 'Subscription not found');
    sendOk(res, { deleted: true });
  }));

  // ── Broadcast — EDGE broadcastHandler (stores an announcement + notifies everyone) ──
  const ANNOUNCEMENT_LABELS = { sos: 'URGENT', holiday: 'Holiday Notice', event: 'Announcement', general: 'Notice', app_update: 'App Update' };
  r.post('/broadcast', requireRole('hr-admin', 'owner'), ah(async (req, res) => {
    const { type, message, target = 'all' } = req.body || {};
    if (!type || !message || !String(message).trim()) throw httpError(400, 'type and message are required');
    if (!ANNOUNCEMENT_LABELS[type]) throw httpError(400, 'type must be sos | holiday | event | general | app_update');
    const db = forOrg(req.user.orgId);
    const admin = await db.Employee.findOne({ empId: req.user.empId }, { empId: 1, name: 1, designation: 1 }).lean();
    if (!admin) throw httpError(404, 'Admin employee not found');
    const tgt = target && target !== 'all' ? String(target) : 'all';
    const a = await db.Announcement.create({
      type, message: String(message).trim().slice(0, 1000), target: tgt,
      announcedByEmpId: admin.empId, announcedByName: admin.name, announcedByDesignation: admin.designation || null,
    });
    // CLOUD: every active employee gets an inbox row (EDGE only stores for phones with a push token).
    const recipients = tgt === 'all'
      ? (await db.Employee.find({ status: 'active' }, { empId: 1 }).lean()).map((e) => e.empId)
      : [tgt];
    await notifyEmployees(db, recipients, {
      type: 'ANNOUNCEMENT', title: ANNOUNCEMENT_LABELS[type], body: a.message,
      data: { announcementType: type, id: String(a._id) },
    });
    sendOk(res, { id: String(a._id), sentTo: recipients.length });
  }));

  // ── Notifications inbox (own rows only) ──────────────────────────────────
  const serializeNotification = (n) => ({
    id: String(n._id), type: n.type, title: n.title, body: n.body || null, data: n.data || {},
    createdAt: n.createdAt, read: Boolean(n.readAt),
  });

  r.get('/notifications', ah(async (req, res) => {
    const db = forOrg(req.user.orgId);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
    const q = { empId: req.user.empId };
    const before = req.query.before ? new Date(String(req.query.before)) : null;
    if (before && !Number.isNaN(before.getTime())) q.createdAt = { $lt: before };
    const [rows, unread] = await Promise.all([
      db.AppNotification.find(q).sort({ createdAt: -1 }).limit(limit).lean(),
      db.AppNotification.countDocuments({ empId: req.user.empId, readAt: null }),
    ]);
    sendOk(res, rows.map(serializeNotification), { unread });
  }));

  r.get('/notifications/unread-count', ah(async (req, res) => {
    sendOk(res, { unread: await forOrg(req.user.orgId).AppNotification.countDocuments({ empId: req.user.empId, readAt: null }) });
  }));

  r.post('/notifications/read', ah(async (req, res) => {
    const { ids, all } = req.body || {};
    const q = { empId: req.user.empId, readAt: null };
    if (all === true) { /* every unread row of mine */ }
    else if (Array.isArray(ids) && ids.length) {
      const valid = ids.map(String).filter((x) => /^[a-f0-9]{24}$/i.test(x));
      q._id = { $in: valid };
    } else throw httpError(400, 'Send ids (array) or all: true');
    const r0 = await forOrg(req.user.orgId).AppNotification.updateMany(q, { $set: { readAt: new Date() } });
    sendOk(res, { updated: r0.modifiedCount });
  }));

  // ── Analytics — EDGE getAnalyticsHandler: 7-day trend + today by department ──
  r.get('/analytics', requireRole('hr-admin', 'owner'), ah(async (req, res) => {
    const db = forOrg(req.user.orgId);
    const tz = req.org.tzOffsetMin;
    const dates = [];
    for (let i = 6; i >= 0; i--) dates.push(toLocalParts(new Date(Date.now() - i * 86400000), tz).date);
    const today = dates[6];
    const emps = await db.Employee.find({ status: 'active' }, { empId: 1, department: 1 }).lean();
    const active = new Set(emps.map((e) => e.empId));
    const days = await db.AttendanceDay.find({ date: { $in: dates }, status: 'present' }, { empId: 1, date: 1 }).lean();
    const presentOn = new Map(dates.map((d) => [d, new Set()]));
    for (const d of days) if (active.has(d.empId)) presentOn.get(d.date).add(d.empId);
    const sevenDayTrend = dates.map((date) => ({ date, present: presentOn.get(date).size, total: emps.length }));

    const deptOf = (e) => (e.department && String(e.department).trim()) || 'Unknown';
    const totals = new Map();
    const present = new Map();
    for (const e of emps) {
      const k = deptOf(e);
      totals.set(k, (totals.get(k) || 0) + 1);
      if (presentOn.get(today).has(e.empId)) present.set(k, (present.get(k) || 0) + 1);
    }
    const departmentBreakdown = [...totals.keys()].sort().map((dept) => ({ dept, total: totals.get(dept), present: present.get(dept) || 0 }));
    sendOk(res, { sevenDayTrend, departmentBreakdown });
  }));

  return r;
}

module.exports = { apkRouter, recordCheckIn, recordCheckOut, openShift, notifyWatchers };
