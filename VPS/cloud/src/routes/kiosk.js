'use strict';
/**
 * Shared attendance phones ("kiosks"), KIOSK_FACE_XLSX_PLAN.md section 3. Mounted under /api/v1/apk.
 * Owner/HR create a kiosk and get a 6-digit pairing code; the shared phone pairs with it and then
 * calls the /kiosk/* endpoints with header X-Kiosk-Token. Face templates stay on the kiosk phone —
 * the cloud only keeps the marker "employee X enrolled on kiosk Y".
 */
const crypto = require('crypto');
const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { forOrg } = require('../tenancy');
const { Organisation } = require('../models');
const { requireAuth, requireRole, orgCodeFrom } = require('../auth');
const { sendOk, httpError, codedError } = require('../lib/http');
const { verifySecret } = require('../lib/password');
const { toLocalParts } = require('../lib/time');
const { recordCheckIn, recordCheckOut, openShift, notifyWatchers } = require('./apk');

const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const sha256 = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
const str = (v, max) => (v == null ? '' : String(v).trim().slice(0, max));
const PAIR_TTL_MS = 10 * 60000;
const MAX_KIOSKS = 10;
const REPEAT_MS = 2 * 60000;         // a second scan within 2 minutes of a check-in does nothing
const SEEN_EVERY_MS = 60000;
const ADMIN_ROLES = ['owner', 'hr-admin'];

// Wrong pairing codes per org: 5 per 10 minutes, then 429 (in memory; resets on restart).
const pairFails = new Map();
function pairLimited(orgId) {
  const now = Date.now();
  const list = (pairFails.get(orgId) || []).filter((t) => now - t < PAIR_TTL_MS);
  pairFails.set(orgId, list);
  return list.length >= 5;
}
const pairFailed = (orgId) => { pairFails.set(orgId, [...(pairFails.get(orgId) || []), Date.now()]); };

const newPairCode = () => String(crypto.randomInt(0, 1000000)).padStart(6, '0');
const idOr404 = (id) => { if (!mongoose.isValidObjectId(id)) throw httpError(404, 'Kiosk not found'); return id; };
const validLocation = (l) => (l && Number.isFinite(Number(l.lat)) && Number.isFinite(Number(l.lon))
  && Math.abs(Number(l.lat)) <= 90 && Math.abs(Number(l.lon)) <= 180
  ? { lat: Number(l.lat), lon: Number(l.lon), accuracy: Number.isFinite(Number(l.accuracy)) ? Number(l.accuracy) : null } : null);

function serializeKiosk(k, enrolledCount = 0) {
  return {
    id: String(k._id), label: k.label, status: k.status, deviceName: k.deviceName || null,
    pairedAt: k.pairedAt || null, lastSeenAt: k.lastSeenAt || null, enrolledCount,
    pairExpiresAt: k.status === 'pending' ? k.pairExpiresAt || null : null,
  };
}

// X-Kiosk-Token → req.org, req.kiosk, req.db. A revoked or deleted kiosk gets 401 KIOSK_REVOKED.
function requireKiosk(config) {
  return async (req, res, next) => {
    try {
      const token = String(req.get('x-kiosk-token') || '');
      if (!token) throw httpError(401, 'Kiosk token required');
      let p;
      try { p = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] }); } catch { throw codedError(401, 'KIOSK_REVOKED', 'This kiosk is no longer connected. Pair it again.'); }
      if (p.purpose !== 'kiosk' || !p.orgId || !p.kioskId) throw codedError(401, 'KIOSK_REVOKED', 'This kiosk is no longer connected. Pair it again.');
      const org = await Organisation.findById(p.orgId).lean();
      if (!org) throw codedError(401, 'KIOSK_REVOKED', 'This kiosk is no longer connected. Pair it again.');
      if (org.status !== 'active') throw httpError(403, 'This company account is suspended');
      const db = forOrg(org._id);
      const kiosk = await db.Kiosk.findOne({ _id: p.kioskId }).lean();
      if (!kiosk || kiosk.status !== 'active') throw codedError(401, 'KIOSK_REVOKED', 'This kiosk was removed by your company. Pair it again.');
      if (!kiosk.lastSeenAt || Date.now() - new Date(kiosk.lastSeenAt) > SEEN_EVERY_MS) {
        db.Kiosk.updateOne({ _id: kiosk._id }, { $set: { lastSeenAt: new Date() } }).catch(() => {});
      }
      Object.assign(req, { org, kiosk, db, kioskId: String(kiosk._id) });
      next();
    } catch (e) { next(e); }
  };
}

function kioskRouter(config) {
  const r = express.Router();
  const auth = requireAuth(config);
  const staff = requireRole(...ADMIN_ROLES);
  const kioskAuth = requireKiosk(config);

  // ── Owner / HR ────────────────────────────────────────────────────────────
  r.post('/kiosks', auth, staff, ah(async (req, res) => {
    const label = str(req.body?.label, 60);
    if (!label) throw httpError(400, 'label is required');
    const db = forOrg(req.user.orgId);
    if (await db.Kiosk.countDocuments({ status: { $ne: 'revoked' } }) >= MAX_KIOSKS) {
      throw codedError(409, 'KIOSK_LIMIT', `A company can have at most ${MAX_KIOSKS} kiosk phones. Remove one first.`);
    }
    const code = newPairCode();
    const k = await db.Kiosk.create({ label, status: 'pending', pairCodeHash: sha256(code), pairExpiresAt: new Date(Date.now() + PAIR_TTL_MS), createdBy: req.user.empId });
    await db.AuditLog.create({ actor: req.user.empId, action: 'kiosk-created', detail: { kioskId: String(k._id), label } });
    sendOk(res, { id: String(k._id), label, pairingCode: code, expiresAt: k.pairExpiresAt });
  }));

  r.get('/kiosks', auth, staff, ah(async (req, res) => {
    const db = forOrg(req.user.orgId);
    const [rows, counts] = await Promise.all([
      db.Kiosk.find({ status: { $ne: 'revoked' } }).sort({ createdAt: 1 }).lean(),
      db.KioskEnrolment.aggregate([{ $group: { _id: '$kioskId', n: { $sum: 1 } } }]),
    ]);
    const n = new Map(counts.map((c) => [c._id, c.n]));
    sendOk(res, rows.map((k) => serializeKiosk(k, n.get(String(k._id)) || 0)));
  }));

  r.post('/kiosks/:id/new-code', auth, staff, ah(async (req, res) => {
    const db = forOrg(req.user.orgId);
    const code = newPairCode();
    const k = await db.Kiosk.findOneAndUpdate({ _id: idOr404(req.params.id), status: 'pending' },
      { $set: { pairCodeHash: sha256(code), pairExpiresAt: new Date(Date.now() + PAIR_TTL_MS) } }, { new: true }).lean();
    if (!k) throw httpError(404, 'Kiosk not found or already paired');
    sendOk(res, { id: String(k._id), label: k.label, pairingCode: code, expiresAt: k.pairExpiresAt });
  }));

  r.delete('/kiosks/:id', auth, staff, ah(async (req, res) => {
    const db = forOrg(req.user.orgId);
    const k = await db.Kiosk.findOneAndUpdate({ _id: idOr404(req.params.id), status: { $ne: 'revoked' } },
      { $set: { status: 'revoked', pairCodeHash: null } }, { new: true }).lean();
    if (!k) throw httpError(404, 'Kiosk not found');
    await db.KioskEnrolment.deleteMany({ kioskId: String(k._id) });
    await db.AuditLog.create({ actor: req.user.empId, action: 'kiosk-revoked', detail: { kioskId: String(k._id) } });
    sendOk(res, { id: String(k._id), status: 'revoked' });
  }));

  // ── Kiosk phone: pairing (public) ─────────────────────────────────────────
  r.post('/kiosk/pair', ah(async (req, res) => {
    const code = orgCodeFrom(req);
    const pairingCode = str(req.body?.pairingCode, 12);
    if (!code || !/^\d{6}$/.test(pairingCode)) throw httpError(400, 'Company code and the 6-digit pairing code are required');
    const org = await Organisation.findOne({ orgCode: code }).lean();
    if (!org) throw httpError(404, 'Company code not found');
    if (org.status !== 'active') throw httpError(403, 'This company account is suspended');
    const orgId = String(org._id);
    if (pairLimited(orgId)) throw codedError(429, 'RATE_LIMITED', 'Too many wrong codes. Wait 10 minutes and try again.');
    const db = forOrg(org._id);
    const now = new Date();
    const k = await db.Kiosk.findOneAndUpdate(
      { status: 'pending', pairCodeHash: sha256(pairingCode), pairExpiresAt: { $gt: now } },
      { $set: { status: 'active', pairCodeHash: null, pairExpiresAt: null, pairedAt: now, lastSeenAt: now, deviceName: str(req.body?.deviceName, 80) || null, location: validLocation(req.body?.location) } },
      { new: true },
    ).lean();
    if (!k) {
      pairFailed(orgId);
      throw codedError(400, 'PAIRING_CODE_INVALID', 'That pairing code is wrong or has expired. Create a new one in the admin app.');
    }
    await db.AuditLog.create({ actor: 'kiosk', action: 'kiosk-paired', detail: { kioskId: String(k._id), deviceName: k.deviceName } });
    const kioskToken = jwt.sign({ purpose: 'kiosk', orgId, kioskId: String(k._id) }, config.jwtSecret, { algorithm: 'HS256' });
    sendOk(res, { kioskToken, kioskId: String(k._id), label: k.label, companyName: org.name, orgCode: org.orgCode });
  }));

  // ── Kiosk phone (X-Kiosk-Token) ───────────────────────────────────────────
  r.get('/kiosk/roster', kioskAuth, ah(async (req, res) => {
    const [emps, marks] = await Promise.all([
      req.db.Employee.find({ status: 'active' }, { empId: 1, empCode: 1, name: 1, department: 1 }).sort({ name: 1 }).lean(),
      req.db.KioskEnrolment.find({ kioskId: req.kioskId }, { empId: 1 }).lean(),
    ]);
    const here = new Set(marks.map((m) => m.empId));
    sendOk(res, emps.map((e) => ({ empId: e.empId, empCode: e.empCode, name: e.name, department: e.department || null, enrolledHere: here.has(e.empId) })),
      { companyName: req.org.name, label: req.kiosk.label });
  }));

  // Checks an employee's own login (or an owner/HR login enrolling someone else) before the kiosk
  // saves a face template. Also used by the kiosk's "Exit kiosk mode" (role tells it who it is).
  r.post('/kiosk/enroll-auth', kioskAuth, ah(async (req, res) => {
    const { empCode, password, forEmpId } = req.body || {};
    if (!empCode || !password) throw httpError(400, 'empCode and password are required');
    const id = String(empCode).trim();
    const who = await req.db.Employee.findOne({ $or: [{ empCode: id }, { email: id.toLowerCase() }] })
      .collation({ locale: 'en', strength: 2 }).lean();
    if (!who || who.status !== 'active' || !verifySecret(String(password), who.tempPasswordHash || who.passwordHash)) {
      throw httpError(401, 'Invalid Employee ID or password');
    }
    let target = who;
    if (forEmpId && String(forEmpId) !== who.empId) {
      if (!ADMIN_ROLES.includes(who.appRole)) throw httpError(403, 'Only the owner or HR can enrol another employee');
      target = await req.db.Employee.findOne({ empId: String(forEmpId), status: 'active' }).lean();
      if (!target) throw httpError(404, 'Employee not found');
    }
    const enrollToken = jwt.sign({ purpose: 'kiosk-enroll', kioskId: req.kioskId, empId: target.empId, by: who.empId }, config.jwtSecret, { algorithm: 'HS256', expiresIn: '5m' });
    sendOk(res, { empId: target.empId, empCode: target.empCode, name: target.name, role: who.appRole, enrollToken });
  }));

  r.post('/kiosk/enrolled', kioskAuth, ah(async (req, res) => {
    let p;
    try { p = jwt.verify(String(req.body?.enrollToken || ''), config.jwtSecret, { algorithms: ['HS256'] }); }
    catch { throw httpError(401, 'The enrolment took too long. Log in again to enrol.'); }
    if (p.purpose !== 'kiosk-enroll' || p.kioskId !== req.kioskId) throw httpError(401, 'Invalid enrolment token');
    const enrolledAt = new Date();
    await req.db.KioskEnrolment.updateOne({ kioskId: req.kioskId, empId: p.empId }, { $set: { enrolledAt } }, { upsert: true });
    await req.db.AuditLog.create({ actor: p.by, action: 'kiosk-face-enrolled', detail: { kioskId: req.kioskId, empId: p.empId } });
    sendOk(res, { empId: p.empId, enrolledAt });
  }));

  r.delete('/kiosk/enrolled/:empId', kioskAuth, ah(async (req, res) => {
    await req.db.KioskEnrolment.deleteOne({ kioskId: req.kioskId, empId: String(req.params.empId) });
    sendOk(res, { empId: String(req.params.empId), removed: true });
  }));

  // One scan: the server decides check-in or check-out. Returns { action, name, time, ... }.
  async function punch(req, rec, { live }) {
    const { empId, timestamp, similarity, liveness, clientRef } = rec || {};
    if (!empId || !timestamp || !clientRef) throw httpError(400, 'empId, timestamp and clientRef are required');
    if (liveness !== 'PASSED') throw httpError(422, 'Liveness check did not pass');
    const at = new Date(timestamp);
    if (Number.isNaN(at.getTime())) throw httpError(400, 'timestamp is not a valid date');
    if (at.getTime() > Date.now() + 5 * 60000) throw httpError(400, 'timestamp is in the future');
    const ref = `kiosk:${req.kioskId}:${str(clientRef, 100)}`;
    const db = req.db;
    const emp = await db.Employee.findOne({ empId: String(empId), status: 'active' }).lean();
    if (!emp) throw httpError(404, 'Employee not found');
    if (!(await db.KioskEnrolment.exists({ kioskId: req.kioskId, empId: emp.empId }))) {
      throw codedError(403, 'NOT_ENROLLED_HERE', `${emp.name} has not enrolled on this kiosk.`);
    }
    const dup = await db.Punch.findOne({ clientRef: ref }).lean();
    if (dup) return { action: dup.eventType, name: emp.name, time: dup.time, duplicate: true };

    const tz = req.org.tzOffsetMin;
    const open = await openShift(db, req.org, emp.empId, at);
    if (open && at - new Date(open.at) < REPEAT_MS) return { action: 'none', alreadyMarked: true, name: emp.name, time: open.time };
    if (open) {
      const out = await recordCheckOut(db, req.org, emp.empId, at, { source: 'kiosk', clientRef: ref });
      if (live) notifyWatchers(db, emp, 'checkout', out.time, out.workType);
      return { action: 'out', name: emp.name, time: out.time, hoursWorked: out.hoursWorked };
    }
    const loc = req.kiosk.location && req.kiosk.location.lat != null ? req.kiosk.location : null;
    await recordCheckIn(db, req.org, emp, { workType: 'office', timestamp: at.toISOString(), similarity, liveness, location: loc, deviceId: req.kioskId, source: 'kiosk', clientRef: ref, skipGeofence: true });
    const time = toLocalParts(at, tz).time;
    if (live) notifyWatchers(db, emp, 'checkin', time, 'office');
    return { action: 'in', name: emp.name, time };
  }

  r.post('/kiosk/punch', kioskAuth, ah(async (req, res) => {
    sendOk(res, await punch(req, req.body, { live: true }));
  }));

  r.post('/kiosk/punch/batch', kioskAuth, ah(async (req, res) => {
    const records = req.body?.records;
    if (!Array.isArray(records) || !records.length) throw httpError(400, 'records array is required');
    if (records.length > 500) throw httpError(400, 'At most 500 records per batch');
    // Oldest first, so in/out pairs come out in the order they happened.
    const sorted = [...records].sort((a, b) => String(a?.timestamp).localeCompare(String(b?.timestamp)));
    let synced = 0, skipped = 0, failed = 0;
    const results = [];
    for (const rec of sorted) {
      try {
        const out = await punch(req, rec, { live: false });
        if (out.duplicate || out.action === 'none') skipped++; else synced++;
        results.push({ clientRef: rec.clientRef, ...out });
      } catch (e) {
        failed++;
        results.push({ clientRef: rec && rec.clientRef, error: e.errorCode || e.message });
      }
    }
    sendOk(res, { synced, skipped, failed, results });
  }));

  return r;
}

module.exports = { kioskRouter, requireKiosk };
