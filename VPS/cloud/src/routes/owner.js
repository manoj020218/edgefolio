'use strict';
/**
 * Phase 4 — app-only companies and owner tools (mounted at /api/v1/apk BEFORE routes/apk.js, which
 * puts everything after its public routes behind auth).
 *
 *   POST /signup                       Google sign-in → register on the billing platform (or use an
 *                                      existing licence key) → company + owner, logged in
 *   POST /auth/google                  owner/HR sign-in with Google (picks a company if several)
 *   GET  /company                      company code, licence key, links to share (owner/HR)
 *   POST /employees                    add an employee (app-only companies) → temporary password
 *   POST /employees/:id/reset-password new temporary password
 *   PATCH /employees/:id               edit / enable / deactivate
 *   GET  /reports/attendance/link      short-lived link to the monthly attendance CSV
 * and, mounted separately at /api/v1/reports:
 *   GET  /attendance.csv?t=…           the CSV itself (opened in the phone's browser)
 *   GET  /attendance.xlsx?t=…          the Excel workbook (format=xlsx links)
 *
 * Companies linked to an EDGE desktop get their employees from EDGE, so employee edits here are
 * refused with MANAGED_IN_EDGE (EDGE owns the employee master).
 */
const crypto = require('crypto');
const mongoose = require('mongoose');
const express = require('express');
const { toLocalParts, isoLocal, instantOf, workedBetween, offsetLabel, todayLocal } = require('../lib/time');
const jwt = require('jsonwebtoken');
const { Organisation, Employee } = require('../models');
const { forOrg } = require('../tenancy');
const { createOrgRecord, randomTempPassword } = require('../orgAdmin');
const { signToken, requireAuth, requireRole, orgCodeFrom } = require('../auth');
const { sendOk, httpError, codedError } = require('../lib/http');
const { hashSecret } = require('../lib/password');
const { loadShifts } = require('../lib/shifts');
const { resolveShift, computeDay, monthDays, summarize } = require('../lib/dayStatus');
const { eachDate, leaveTypesOf } = require('../lib/leave');

const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const str = (v, max = 120) => (v == null || String(v).trim() === '' ? null : String(v).trim().slice(0, max));
const ROLES = ['owner', 'hr-admin', 'employee'];

function loginPayload(config, org, emp) {
  return {
    token: signToken(config, org, emp),
    orgCode: org.orgCode,
    companyName: org.name,
    user: {
      empId: emp.empId, empCode: emp.empCode, name: emp.name, department: emp.department,
      designation: emp.designation, role: emp.appRole, isFieldEmployee: Boolean(emp.isFieldEmployee),
      passwordMustChange: false,
    },
  };
}

function edgeLinked(org) { return Boolean(org.edgeMachineId); }

function ownerRouter(config, { google, billing }) {
  const r = express.Router();
  const auth = requireAuth(config);

  // ── Create a company from the app ──────────────────────────────────────────
  r.post('/signup', ah(async (req, res) => {
    const b = req.body || {};
    const companyName = str(b.companyName, 120);
    const phone = str(b.phone, 20);
    const licenseKeyIn = str(b.licenseKey, 100);
    if (!companyName) throw httpError(400, 'Company name is required');
    const g = await google(b.idToken);
    const ownerName = str(b.ownerName, 80) || g.name;

    let licenseKey = licenseKeyIn;
    let billingClientId = null;
    if (licenseKey) {
      // Using an existing licence (e.g. from EdgeFolio desktop or the website): it must belong to
      // this Google account, or anyone holding a key could take over a company.
      const lic = await billing.verifyLicense(licenseKey).catch((e) => { throw e.status === 404 ? codedError(404, 'LICENCE_NOT_FOUND', 'That licence key was not found.') : e; });
      if (!lic.valid) throw codedError(403, 'LICENCE_INVALID', 'That licence key is not active.');
      if (String(lic.ownerEmail || '').toLowerCase() !== g.email) {
        throw codedError(403, 'LICENCE_EMAIL_MISMATCH', 'This licence is registered to a different email. Sign in with that Google account.');
      }
      billingClientId = lic.clientId || null;
    } else {
      if (!phone || !/^\+?\d{7,15}$/.test(phone.replace(/[\s\-()]/g, ''))) throw httpError(400, 'A valid mobile number is required');
      try {
        const s = await billing.signup({ companyName, contactName: ownerName, phone, email: g.email });
        licenseKey = s.licenseKey;
      } catch (e) {
        if (e.status !== 409) throw e;
        // Already registered (e.g. EdgeFolio for Windows or the website). Google has just proved this
        // email is theirs, so reuse that licence instead of failing. If only the PHONE matched a
        // different owner, there is nothing of theirs to reuse — explain instead.
        const lic = billing.findLicenseByEmail ? await billing.findLicenseByEmail(g.email).catch(() => null) : null;
        if (!lic || !lic.valid || String(lic.ownerEmail || '').toLowerCase() !== g.email) {
          throw codedError(409, 'LICENCE_EXISTS', 'This mobile number is already registered with a different email. Use another mobile number, or sign in with the Google account it was registered with.');
        }
        licenseKey = lic.licenseKey;
        billingClientId = lic.clientId || null;
      }
    }

    // Same licence already has a company (e.g. EDGE connected first): sign the owner in instead.
    const existing = await Organisation.findOne({ licenseKey }).lean();
    if (existing) {
      const db = forOrg(existing._id);
      let owner = await db.Employee.findOne({ email: g.email, status: 'active' }).lean();
      if (!owner) {
        await db.Employee.create({ empId: `cloud-${crypto.randomUUID()}`, empCode: 'OWNER', name: ownerName, email: g.email, appRole: 'owner', googleSub: g.sub });
        owner = await db.Employee.findOne({ email: g.email }).lean();
      }
      return sendOk(res, { ...loginPayload(config, existing, owner), licenseKey, created: false });
    }

    const org = await createOrgRecord({ name: companyName, licenseKey, billingClientId });
    const db = forOrg(org._id);
    const owner = await db.Employee.create({
      empId: `cloud-${crypto.randomUUID()}`, empCode: 'OWNER', name: ownerName, email: g.email, appRole: 'owner', googleSub: g.sub,
    });
    await db.AuditLog.create({ actor: owner.empId, action: 'org-signup', detail: { via: licenseKeyIn ? 'licence' : 'billing-signup' } });
    billing.link({ licenseKey, orgCode: org.orgCode, maxActiveEmployees: org.maxActiveEmployees }).catch(() => {});   // best effort
    sendOk(res, { ...loginPayload(config, org, owner), licenseKey, created: true });
  }));

  // ── Sign in with Google (owners / HR) ──────────────────────────────────────
  r.post('/auth/google', ah(async (req, res) => {
    const g = await google(req.body?.idToken);
    const code = orgCodeFrom(req);
    const filter = { email: g.email, status: 'active', mobileLoginEnabled: true };
    let candidates = await Employee.find(filter).lean();
    if (code) {
      const org = await Organisation.findOne({ orgCode: code }).lean();
      candidates = org ? candidates.filter((e) => String(e.orgId) === String(org._id)) : [];
    }
    if (!candidates.length) throw codedError(404, 'NO_ACCOUNT', 'No company uses this Google account yet. Create a company, or sign in with your Employee ID.');
    const orgs = await Organisation.find({ _id: { $in: candidates.map((e) => e.orgId) }, status: 'active' }).lean();
    if (orgs.length > 1) return sendOk(res, { chooseCompany: orgs.map((o) => ({ orgCode: o.orgCode, companyName: o.name })) });
    if (!orgs.length) throw httpError(403, 'This company account is suspended');
    const emp = candidates.find((e) => String(e.orgId) === String(orgs[0]._id));
    if (!emp.googleSub) await forOrg(orgs[0]._id).Employee.updateOne({ empId: emp.empId }, { $set: { googleSub: g.sub } });
    sendOk(res, loginPayload(config, orgs[0], emp));
  }));

  // ── Company screen ─────────────────────────────────────────────────────────
  r.get('/company', auth, requireRole('owner', 'hr-admin'), ah(async (req, res) => {
    const db = forOrg(req.user.orgId);
    const [activeEmployees, owner] = await Promise.all([
      db.Employee.countDocuments({ status: 'active' }),
      db.Employee.findOne({ appRole: 'owner', status: 'active' }).sort({ createdAt: 1 }).lean(),
    ]);
    const org = req.org;
    sendOk(res, {
      orgCode: org.orgCode,
      companyName: org.name,
      licenseKey: req.user.role === 'owner' ? (org.licenseKey || null) : null,   // licence key: owner only
      ownerEmail: owner?.email || null,
      activeEmployees,
      linkedToPc: edgeLinked(org),
      employeesManagedIn: edgeLinked(org) ? 'pc' : 'app',
      pcDownloadUrl: config.pcDownloadUrl,
      appDownloadUrl: config.appDownloadUrl,
    });
  }));

  // Owner edits the company name (app-only companies; a PC-linked company takes its name from the PC).
  r.patch('/company', auth, requireRole('owner'), ah(async (req, res) => {
    if (edgeLinked(req.org)) throw codedError(409, 'MANAGED_IN_EDGE', 'The company name comes from EdgeFolio on the office PC. Change it there.');
    const name = str(req.body?.companyName, 120);
    if (!name || name.length < 2) throw httpError(400, 'Enter the company name');
    await Organisation.updateOne({ _id: req.org._id }, { $set: { name } });
    await forOrg(req.user.orgId).AuditLog.create({ actor: req.user.empId, action: 'company-renamed', detail: { from: req.org.name, to: name } });
    sendOk(res, { companyName: name });
  }));

  // ── Employees (app-only companies) ─────────────────────────────────────────
  const notOnPc = (req) => { if (edgeLinked(req.org)) throw codedError(409, 'MANAGED_IN_EDGE', 'Employees for this company are managed in EdgeFolio on the office PC.'); };

  // shiftId: undefined/null = company default; otherwise must be one of this company's shifts.
  const checkShiftId = async (db, v) => {
    if (v === undefined || v === null || v === '') return null;
    if (!mongoose.isValidObjectId(v) || !(await db.Shift.exists({ _id: String(v) }))) throw httpError(400, 'Unknown shift');
    return String(v);
  };

  r.post('/employees', auth, requireRole('owner', 'hr-admin'), ah(async (req, res) => {
    notOnPc(req);
    const b = req.body || {};
    const name = str(b.name, 120);
    if (!name) throw httpError(400, 'Name is required');
    const db = forOrg(req.user.orgId);
    let empCode = str(b.empCode, 30);
    if (!empCode) empCode = `E${String(await db.nextSeq('empCode')).padStart(4, '0')}`;
    const role = ROLES.includes(b.appRole) ? b.appRole : 'employee';
    if (role === 'owner' && req.user.role !== 'owner') throw httpError(403, 'Only the owner can add another owner');
    const shiftId = await checkShiftId(db, b.shiftId);
    const tempPassword = randomTempPassword();
    try {
      await db.Employee.create({
        shiftId,
        empId: `cloud-${crypto.randomUUID()}`, empCode, name, email: str(b.email, 200)?.toLowerCase() || null,
        department: str(b.department, 100), designation: str(b.designation, 100), appRole: role,
        isFieldEmployee: Boolean(b.isFieldEmployee), tempPasswordHash: hashSecret(tempPassword), passwordMustChange: true,
      });
    } catch (e) {
      if (e.code === 11000) throw httpError(409, `Employee ID ${empCode} is already used`);
      throw e;
    }
    const emp = await db.Employee.findOne({ empCode }).collation({ locale: 'en', strength: 2 }).lean();
    await db.AuditLog.create({ actor: req.user.empId, action: 'employee-added', detail: { empCode } });
    sendOk(res, { empId: emp.empId, empCode, name, appRole: role, shiftId, tempPassword, orgCode: req.org.orgCode, appDownloadUrl: config.appDownloadUrl });
  }));

  r.post('/employees/:id/reset-password', auth, requireRole('owner', 'hr-admin'), ah(async (req, res) => {
    notOnPc(req);
    const db = forOrg(req.user.orgId);
    const emp = await db.Employee.findOne({ empId: req.params.id }).lean();
    if (!emp) throw httpError(404, 'Employee not found');
    if (emp.appRole === 'owner' && req.user.role !== 'owner') throw httpError(403, 'Only the owner can reset an owner\'s password');
    const tempPassword = randomTempPassword();
    await db.Employee.updateOne({ empId: emp.empId }, { $set: { tempPasswordHash: hashSecret(tempPassword), passwordMustChange: true } });
    await db.AuditLog.create({ actor: req.user.empId, action: 'password-reset', detail: { empCode: emp.empCode } });
    sendOk(res, { empId: emp.empId, empCode: emp.empCode, tempPassword });
  }));

  r.patch('/employees/:id', auth, requireRole('owner', 'hr-admin'), ah(async (req, res) => {
    const b = req.body || {};
    const db = forOrg(req.user.orgId);
    const emp = await db.Employee.findOne({ empId: req.params.id }).lean();
    if (!emp) throw httpError(404, 'Employee not found');
    const $set = {};
    // Mobile login on/off is allowed for every company (EDGE's own app does the same); the rest only
    // for app-only companies.
    if (typeof b.mobileLoginEnabled === 'boolean' || b.mobileLoginEnabled === 0 || b.mobileLoginEnabled === 1) $set.mobileLoginEnabled = Boolean(b.mobileLoginEnabled);
    const editable = ['shiftId', 'name', 'department', 'designation', 'email', 'appRole', 'status', 'isFieldEmployee'];
    if (editable.some((k) => k in b)) {
      notOnPc(req);
      if ('shiftId' in b) $set.shiftId = await checkShiftId(db, b.shiftId);
      if ('name' in b && str(b.name)) $set.name = str(b.name);
      for (const k of ['department', 'designation']) if (k in b) $set[k] = str(b[k], 100);
      if ('email' in b) $set.email = str(b.email, 200)?.toLowerCase() || null;
      if ('isFieldEmployee' in b) $set.isFieldEmployee = Boolean(b.isFieldEmployee);
      if ('status' in b) $set.status = b.status === 'inactive' ? 'inactive' : 'active';
      if ('appRole' in b && ROLES.includes(b.appRole)) {
        if ((b.appRole === 'owner' || emp.appRole === 'owner') && req.user.role !== 'owner') throw httpError(403, 'Only the owner can change owner roles');
        $set.appRole = b.appRole;
      }
      if (emp.empId === req.user.empId && ($set.status === 'inactive' || ($set.appRole && $set.appRole !== emp.appRole))) {
        throw httpError(400, 'You cannot deactivate yourself or change your own role');
      }
    }
    if (!Object.keys($set).length) throw httpError(400, 'Nothing to change');
    await db.Employee.updateOne({ empId: emp.empId }, { $set });
    const after = await db.Employee.findOne({ empId: emp.empId }).lean();
    sendOk(res, { id: after.empId, empCode: after.empCode, name: after.name, appRole: after.appRole, status: after.status, shiftId: after.shiftId || null, mobileLoginEnabled: after.mobileLoginEnabled ? 1 : 0 });
  }));

  // ── Monthly attendance export ──────────────────────────────────────────────
  r.get('/reports/attendance/link', auth, requireRole('owner', 'hr-admin'), ah(async (req, res) => {
    const month = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : null;
    if (!month) throw httpError(400, 'month=YYYY-MM is required');
    const format = ['excel', 'xlsx'].includes(req.query.format) ? req.query.format : 'csv';
    const t = jwt.sign({ purpose: 'report-attendance', orgId: req.user.orgId, month, format }, config.jwtSecret, { expiresIn: '10m', algorithm: 'HS256' });
    const file = format === 'xlsx' ? 'attendance.xlsx' : 'attendance.csv';
    sendOk(res, { url: `${config.publicBaseUrl}/api/v1/reports/${file}?t=${encodeURIComponent(t)}`, expiresInSec: 600 });
  }));

  return r;
}

// Every employee-day of a month for the export (CSV and Excel share it, so both stay equal).
// Row values are raw (numbers stay numbers); the CSV writer formats them.
async function monthExport(org, month) {
  const db = forOrg(org._id);
  const [days, emps, shifts, holidays, leaves] = await Promise.all([
    db.AttendanceDay.find({ date: { $regex: `^${month}-` } }).sort({ date: 1 }).lean(),
    db.Employee.find({}, { empId: 1, empCode: 1, name: 1, department: 1, shiftId: 1, status: 1 }).lean(),
    loadShifts(db, org),
    db.Holiday.find({ date: { $regex: `^${month}-` } }).lean(),
    db.EmployeeRequest.find({ type: 'leave', status: 'approved', fromDate: { $lte: `${month}-31` }, toDate: { $gte: `${month}-01` } }, { empId: 1, leaveType: 1, fromDate: 1, toDate: 1, days: 1, halfDay: 1 }).lean(),
  ]);
  const tz = org.tzOffsetMin ?? 330;
  const holName = new Map(holidays.map((h) => [h.date, h.name || '']));
  const byId = new Map(emps.map((e) => [e.empId, e]));
  // Approved leave on days with no attendance row becomes a row too (day_status = leave). A punch wins.
  const leaveMap = new Map();
  for (const lv of leaves) for (const date of eachDate(lv.fromDate, lv.toDate)) leaveMap.set(`${lv.empId}|${date}`, lv.leaveType);
  const have = new Set(days.map((d) => `${d.empId}|${d.date}`));
  const leaveRows = [];
  for (const lv of leaves) {
    for (const date of eachDate(lv.fromDate, lv.toDate)) {
      if (date.startsWith(`${month}-`) && !have.has(`${lv.empId}|${date}`) && byId.has(lv.empId)) { have.add(`${lv.empId}|${date}`); leaveRows.push({ empId: lv.empId, date, leaveOnly: lv.leaveType }); }
    }
  }
  const allRows = days.concat(leaveRows).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const rows = [];
  for (const d of allRows) {
    const e = byId.get(d.empId) || {};
    const shift = resolveShift(shifts, e);
    const base = { date: d.date, empId: d.empId, empCode: e.empCode ?? '', name: e.name ?? '', department: e.department ?? '', utcOffset: offsetLabel(tz), shiftName: shift.name };
    if (d.leaveOnly) {
      const dd = computeDay({ date: d.date, rec: null, shift, holidayName: holName.has(d.date) ? holName.get(d.date) : null, tz, leaveType: d.leaveOnly });
      if (dd.status !== 'leave') continue;   // holiday / weekly off: not a leave day
      rows.push({ ...base, checkIn: '', checkOut: '', workedMinutes: null, workedHours: null, status: '', workType: '', overnight: false, gross: null, brk: null, net: null, netHours: null, dayStatus: 'leave', late: null, early: null });
      continue;
    }
    const inAt = d.checkInAt || instantOf(d.date, d.checkIn, tz);
    let outAt = d.checkOutAt || instantOf(d.date, d.checkOut, tz);
    if (outAt && inAt && outAt < inAt) outAt = new Date(outAt.getTime() + 86400000);   // old overnight rows
    const w = workedBetween(inAt, outAt);
    const dd = computeDay({ date: d.date, rec: d, shift, holidayName: holName.has(d.date) ? holName.get(d.date) : null, tz, leaveType: leaveMap.get(`${d.empId}|${d.date}`) || null });
    const full = dd.status === 'present';
    rows.push({
      ...base, checkIn: isoLocal(inAt, tz), checkOut: isoLocal(outAt, tz),
      workedMinutes: outAt ? w.minutes : null, workedHours: outAt ? w.hours : null,
      status: d.status || '', workType: (d.mode || '').replace('mobile-', ''), overnight: Boolean(outAt && toLocalParts(outAt, tz).date !== d.date),
      gross: full ? dd.grossMinutes : null, brk: full ? dd.breakMinutes : null, net: full ? dd.netMinutes : null, netHours: full ? dd.netHours : null,
      dayStatus: dd.status, late: dd.lateMinutes, early: dd.earlyMinutes,
    });
  }
  return { db, rows, emps, shifts, holidays, leaves, tz, byId };
}

// Public CSV / Excel download (the phone's browser can't send the app's auth header; the link carries a
// 10-minute single-purpose token instead).
function reportsRouter(config) {
  const r = express.Router();
  async function fromLink(req) {
    let p;
    try { p = jwt.verify(String(req.query.t || ''), config.jwtSecret, { algorithms: ['HS256'] }); }
    catch { throw httpError(401, 'This download link has expired. Create a new one in the app.'); }
    if (p.purpose !== 'report-attendance') throw httpError(401, 'Invalid download link');
    const org = await Organisation.findById(p.orgId).lean();
    if (!org) throw httpError(404, 'Company not found');
    return { p, org };
  }

  r.get('/attendance.csv', ah(async (req, res) => {
    const { p, org } = await fromLink(req);
    const { rows } = await monthExport(org, p.month);
    // Column contract (stable — software may parse it):
    //  work_date        YYYY-MM-DD, the shift's START date (a night shift 20:00→04:00 is one row)
    //  employee_id      Employee ID exactly as stored (text; never a number)
    //  employee_name, department   text; department is "" when not set
    //  check_in/out     ISO 8601 local time WITH offset, e.g. 2026-11-03T20:02:11+05:30 ("" if missing)
    //  worked_minutes   whole minutes between first check-in and last check-out (rounded)
    //  worked_hours_2dp worked_minutes / 60, rounded half-up to 2 decimals
    //  shift_name       the employee's shift (the default shift when none is assigned)
    //  gross_minutes    same as worked_minutes; break_minutes = overlap with the shift break when it is unpaid
    //  net_minutes      gross - break; net_hours_2dp = net / 60 half-up (these four are "" without a check-out)
    //  day_status       present | incomplete | leave | holiday | weekly_off | absent
    //  late_minutes, early_leave_minutes  minutes past the shift grace (0 when on time / not a full working day)
    //  status, work_type (office | tour | wfh; kiosk scans are office), overnight (yes | no), utc_offset (+05:30)
    // format=csv: RFC 4180, UTF-8 WITHOUT BOM, CRLF. format=excel: same plus a UTF-8 BOM (so Excel
    // shows non-English names) and employee_id written as ="0012" so Excel keeps leading zeros.
    const excel = p.format === 'excel';
    const esc = (v) => { const s = v == null ? '' : String(v); return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const idCell = (id) => (excel && id ? '"=' + '"'.repeat(2) + String(id).replace(/"/g, '"'.repeat(4)) + '"'.repeat(3) : esc(id ?? ''));
    const n = (v) => (v == null ? '' : v);
    const h2 = (v) => (v == null ? '' : v.toFixed(2));
    const lines = [['work_date', 'employee_id', 'employee_name', 'department', 'check_in', 'check_out', 'worked_minutes', 'worked_hours_2dp', 'status', 'work_type', 'overnight', 'utc_offset', 'shift_name', 'gross_minutes', 'break_minutes', 'net_minutes', 'net_hours_2dp', 'day_status', 'late_minutes', 'early_leave_minutes'].join(',')];
    for (const x of rows) {
      lines.push([
        esc(x.date), idCell(x.empCode), esc(x.name), esc(x.department), esc(x.checkIn), esc(x.checkOut),
        n(x.workedMinutes), h2(x.workedHours), esc(x.status), esc(x.workType), x.overnight ? 'yes' : 'no', x.utcOffset,
        esc(x.shiftName), n(x.gross), n(x.brk), n(x.net), h2(x.netHours), x.dayStatus, n(x.late), n(x.early),
      ].join(','));
    }
    const fname = `attendance-${org.orgCode}-${p.month}${excel ? '-excel' : ''}.csv`;
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="${fname}"`);
    res.send(`${excel ? '﻿' : ''}${lines.join('\r\n')}\r\n`);
  }));

  // Real Excel workbook (KIOSK_FACE_XLSX_PLAN.md section 1): Summary, Daily and Leave sheets.
  r.get('/attendance.xlsx', ah(async (req, res) => {
    const { p, org } = await fromLink(req);
    const ExcelJS = require('exceljs');
    const { db, rows, emps, shifts, holidays, leaves, tz, byId } = await monthExport(org, p.month);
    const types = leaveTypesOf(org);
    const typeName = (k) => (types.find((t) => t.key === k) || {}).name || k;
    const today = todayLocal(tz);
    const wb = new ExcelJS.Workbook();
    wb.creator = 'EdgeFolio';
    const sheet = (name, cols) => {
      const ws = wb.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
      ws.columns = cols.map(([header, key, width, numFmt]) => ({ header, key, width, ...(numFmt ? { style: { numFmt } } : {}) }));
      ws.getRow(1).font = { bold: true };
      return ws;
    };
    const TEXT = '@';

    // Summary: one row per employee who is active or has any row this month.
    const withRows = new Set(rows.map((x) => x.empId));
    const people = emps.filter((e) => e.status === 'active' || withRows.has(e.empId)).sort((a, b) => String(a.name).localeCompare(String(b.name)));
    const recsByEmp = new Map();
    for (const d of await db.AttendanceDay.find({ date: { $regex: `^${p.month}-` } }).lean()) {
      if (!recsByEmp.has(d.empId)) recsByEmp.set(d.empId, []);
      recsByEmp.get(d.empId).push(d);
    }
    const leaveByEmp = new Map();
    for (const lv of leaves) {
      if (!leaveByEmp.has(lv.empId)) leaveByEmp.set(lv.empId, new Map());
      for (const date of eachDate(lv.fromDate, lv.toDate)) if (date.startsWith(`${p.month}-`)) leaveByEmp.get(lv.empId).set(date, lv.leaveType);
    }
    const sum = sheet('Summary', [
      ['Employee ID', 'code', 14, TEXT], ['Name', 'name', 24], ['Department', 'dept', 16], ['Shift', 'shift', 14],
      ['Present', 'present', 9], ['Incomplete', 'incomplete', 11], ['Absent', 'absent', 9], ['Leave', 'leave', 8],
      ['Holidays', 'holidays', 9], ['Weekly offs', 'weeklyOffs', 11], ['Net hours', 'netHours', 10, '0.00'],
      ['Late days', 'lateDays', 10], ['Late minutes', 'lateMinutes', 12], ['Early-leave days', 'earlyDays', 15], ['Early-leave minutes', 'earlyMinutes', 18],
    ]);
    for (const e of people) {
      const shift = resolveShift(shifts, e);
      const s = summarize(monthDays({ month: p.month, recs: recsByEmp.get(e.empId) || [], shift, holidays, tz, today, leaveByDate: leaveByEmp.get(e.empId) || null }));
      sum.addRow({ code: String(e.empCode ?? ''), name: e.name ?? '', dept: e.department ?? '', shift: shift.name, ...s });
    }

    const daily = sheet('Daily', [
      ['Date', 'date', 11], ['Employee ID', 'empCode', 14, TEXT], ['Name', 'name', 24], ['Department', 'department', 16],
      ['Check-in', 'inT', 9], ['Check-out', 'outT', 9], ['Worked minutes', 'workedMinutes', 14], ['Worked hours', 'workedHours', 12, '0.00'],
      ['Work type', 'workType', 10], ['Overnight', 'overnightTxt', 10], ['Shift', 'shiftName', 14],
      ['Gross minutes', 'gross', 13], ['Break minutes', 'brk', 13], ['Net minutes', 'net', 12], ['Net hours', 'netHours', 10, '0.00'],
      ['Day status', 'dayStatus', 12], ['Late minutes', 'late', 12], ['Early-leave minutes', 'early', 18],
    ]);
    const hhmm = (iso) => (iso ? iso.slice(11, 16) : '');
    for (const x of rows) daily.addRow({ ...x, empCode: String(x.empCode), inT: hhmm(x.checkIn), outT: hhmm(x.checkOut), overnightTxt: x.overnight ? 'yes' : 'no' });

    const lsheet = sheet('Leave', [['Employee ID', 'code', 14, TEXT], ['Name', 'name', 24], ['Type', 'type', 12], ['From', 'from', 11], ['To', 'to', 11], ['Days', 'days', 7]]);
    for (const lv of [...leaves].sort((a, b) => (a.fromDate < b.fromDate ? -1 : a.fromDate > b.fromDate ? 1 : 0))) {
      const e = byId.get(lv.empId) || {};
      lsheet.addRow({ code: String(e.empCode ?? ''), name: e.name ?? '', type: typeName(lv.leaveType), from: lv.fromDate, to: lv.toDate, days: lv.days ?? null });
    }

    const buf = await wb.xlsx.writeBuffer();
    res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.set('Content-Disposition', `attachment; filename="attendance-${org.orgCode}-${p.month}.xlsx"`);
    res.send(Buffer.from(buf));
  }));
  return r;
}

module.exports = { ownerRouter, reportsRouter };
