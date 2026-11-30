// Leave from the phone app for PC-linked companies (APK/LEAVE_AND_LATE_PLAN.md section 8).
// Run: ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron --test tests/integration/cloudLeave.test.js
const os = require('os');
const path = require('path');
const fs = require('fs');
const test = require('node:test');
const assert = require('node:assert');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-cloudleave-'));
process.env.EDGEFOLIO_DB_PATH = path.join(tmp, 'test.db');

const { getDb, closeDb } = require('../../backend/config/database');
const { applyCloudLeaveRequests, readLeaves, readEmployees } = require('../../backend/services/cloudSyncService');

let db;
const row = (id) => db.prepare('SELECT * FROM leave_requests WHERE leave_id = ?').get(id);
const thisYear = new Date().getFullYear();

test.before(() => {
  db = getDb();
  db.prepare("INSERT INTO employees (id, emp_code, name, email, department, status, app_role) VALUES ('cl1', 'CL1', 'Leela', 'cl1@x.in', 'Ops', 'active', 'user')").run();
  db.prepare('INSERT OR REPLACE INTO leave_balances (employee_id, annual, sick, casual) VALUES (?, ?, ?, ?)').run('cl1', 10, 5, 7);
});
test.after(() => { closeDb(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('app leave request becomes a pending PC leave; re-sending does not duplicate; unknown employee waits', () => {
  const req = { id: 'a'.repeat(24), leaveId: `CLOUD-${'a'.repeat(24)}`, action: 'new', empId: 'cl1', leaveType: 'sick', fromDate: `${thisYear}-06-02`, toDate: `${thisYear}-06-02`, days: 0.5, halfDay: true, reason: 'Doctor', createdAt: `${thisYear}-06-01T10:00:00.000Z` };
  const ghost = { ...req, id: 'b'.repeat(24), leaveId: `CLOUD-${'b'.repeat(24)}`, empId: 'nobody' };
  assert.deepStrictEqual(applyCloudLeaveRequests([req, ghost]), [req.id]);
  const r = row(req.leaveId);
  assert.deepStrictEqual([r.employee_id, r.employee_name, r.leave_type, r.status, r.days, r.reason, r.request_date],
    ['cl1', 'Leela', 'sick', 'pending', 0.5, '[From app] Half day. Doctor', `${thisYear}-06-01`]);
  assert.deepStrictEqual(applyCloudLeaveRequests([req]), [req.id]);
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM leave_requests WHERE leave_id = ?').get(req.leaveId).n, 1);
  assert.strictEqual(row(ghost.leaveId), undefined);
});

test('cancel from the app cancels a pending PC copy but never an approved one', () => {
  const id = 'c'.repeat(24);
  applyCloudLeaveRequests([{ id, leaveId: `CLOUD-${id}`, action: 'new', empId: 'cl1', leaveType: 'casual', fromDate: `${thisYear}-07-01`, toDate: `${thisYear}-07-02`, days: 2 }]);
  applyCloudLeaveRequests([{ id, leaveId: `CLOUD-${id}`, action: 'cancel' }]);
  assert.strictEqual(row(`CLOUD-${id}`).status, 'cancelled');
  const id2 = 'd'.repeat(24);
  applyCloudLeaveRequests([{ id: id2, leaveId: `CLOUD-${id2}`, action: 'new', empId: 'cl1', leaveType: 'casual', fromDate: `${thisYear}-08-01`, toDate: `${thisYear}-08-01`, days: 1 }]);
  db.prepare("UPDATE leave_requests SET status = 'approved' WHERE leave_id = ?").run(`CLOUD-${id2}`);
  applyCloudLeaveRequests([{ id: id2, leaveId: `CLOUD-${id2}`, action: 'cancel' }]);
  assert.strictEqual(row(`CLOUD-${id2}`).status, 'approved');
});

test('leave snapshot and employee balances for the cloud', () => {
  db.prepare("INSERT INTO leave_requests (leave_id, employee_id, employee_name, leave_type, from_date, to_date, days, reason, status, request_date) VALUES ('OLD-1', 'cl1', 'Leela', 'casual', '2000-01-01', '2000-01-01', 1, '', 'approved', '2000-01-01')").run();
  const leaves = readLeaves();
  assert.ok(leaves.some((l) => l.leaveId === `CLOUD-${'d'.repeat(24)}` && l.status === 'approved'));
  assert.ok(!leaves.some((l) => l.leaveId === 'OLD-1'));               // outside the window
  const emp = readEmployees().find((e) => e.empId === 'cl1');
  assert.deepStrictEqual(emp.leaveBalance, { annual: 10, sick: 5, casual: 7 });
});
