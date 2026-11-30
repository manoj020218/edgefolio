'use strict';
// Kiosk phones + Excel export (APK/KIOSK_FACE_XLSX_PLAN.md sections 1 and 3).
const test = require('node:test');
const assert = require('node:assert');
const ExcelJS = require('exceljs');
const { startServer, makeOrg, makeEmployee, api } = require('./helpers');
const { forOrg } = require('../src/tenancy');

let srv, client, org, owner, emp;
// 03:30Z = 09:00 IST, 12:30Z = 18:00 IST on Mon 2026-11-02 (default shift 08:00-18:00, 30 min lunch).
const T_IN = '2026-11-02T03:30:00.000Z', T_AGAIN = '2026-11-02T03:31:00.000Z', T_OUT = '2026-11-02T12:30:00.000Z';

test.before(async () => {
  srv = await startServer();
  client = api(srv.url);
  org = await makeOrg('KIOS23', 'Kiosk Works', { weeklyOffDays: [0] });
  await makeEmployee(org, { empId: 'own', empCode: 'OWN1', name: 'Asha', role: 'owner' });
  await makeEmployee(org, { empId: 'k1', empCode: '0012', name: 'Ravi', department: 'Store' });
  await makeEmployee(org, { empId: 'k2', empCode: 'K2', name: 'Sita' });
  owner = await client.login('KIOS23', 'OWN1');
  emp = await client.login('KIOS23', '0012');
});
test.after(async () => { await srv.stop(); });

async function kcall(method, path, kioskToken, body) {
  const headers = { 'content-type': 'application/json' };
  if (kioskToken) headers['x-kiosk-token'] = kioskToken;
  const res = await fetch(`${srv.url}/api/v1/apk${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
}

let kioskToken, kioskId;

test('kiosk: owner creates, phone pairs with the code, wrong code refused, employees cannot manage', async () => {
  assert.strictEqual((await client.post('/api/v1/apk/kiosks', { token: emp, body: { label: 'Gate' } })).status, 403);
  const made = await client.post('/api/v1/apk/kiosks', { token: owner, body: { label: 'Gate' } });
  assert.match(made.body.data.pairingCode, /^\d{6}$/);
  const wrong = String((Number(made.body.data.pairingCode) + 1) % 1000000).padStart(6, '0');
  const bad = await kcall('POST', '/kiosk/pair', null, { orgCode: 'KIOS23', pairingCode: wrong });
  assert.deepStrictEqual([bad.status, bad.body.error], [400, 'PAIRING_CODE_INVALID']);
  const pair = await kcall('POST', '/kiosk/pair', null, { orgCode: 'KIOS23', pairingCode: made.body.data.pairingCode, deviceName: 'Redmi', location: { lat: 26.9, lon: 75.8, accuracy: 20 } });
  assert.strictEqual(pair.status, 200);
  ({ kioskToken, kioskId } = pair.body.data);
  assert.deepStrictEqual([pair.body.data.label, pair.body.data.companyName], ['Gate', 'Kiosk Works']);
  // The code is single use.
  assert.strictEqual((await kcall('POST', '/kiosk/pair', null, { orgCode: 'KIOS23', pairingCode: made.body.data.pairingCode })).status, 400);
  const list = await client.get('/api/v1/apk/kiosks', { token: owner });
  assert.deepStrictEqual(list.body.data.map((k) => [k.label, k.status, k.deviceName, k.enrolledCount]), [['Gate', 'active', 'Redmi', 0]]);
  // Kiosk endpoints need the kiosk token, not an employee token.
  assert.strictEqual((await kcall('GET', '/kiosk/roster', null)).status, 401);
  assert.strictEqual((await kcall('GET', '/kiosk/roster', 'nonsense')).body.error, 'KIOSK_REVOKED');
});

test('kiosk: enrol own face with own login; owner enrols someone else; employee cannot', async () => {
  const roster = await kcall('GET', '/kiosk/roster', kioskToken);
  assert.deepStrictEqual(roster.body.data.map((e) => [e.name, e.enrolledHere]), [['Asha', false], ['Ravi', false], ['Sita', false]]);
  assert.strictEqual((await kcall('POST', '/kiosk/enroll-auth', kioskToken, { empCode: '0012', password: 'nope' })).status, 401);
  const mine = await kcall('POST', '/kiosk/enroll-auth', kioskToken, { empCode: '0012', password: 'secret1' });
  assert.deepStrictEqual([mine.body.data.empId, mine.body.data.role], ['k1', 'employee']);
  assert.strictEqual((await kcall('POST', '/kiosk/enroll-auth', kioskToken, { empCode: '0012', password: 'secret1', forEmpId: 'k2' })).status, 403);
  assert.strictEqual((await kcall('POST', '/kiosk/enrolled', kioskToken, { enrollToken: mine.body.data.enrollToken })).status, 200);
  const byOwner = await kcall('POST', '/kiosk/enroll-auth', kioskToken, { empCode: 'OWN1', password: 'secret1', forEmpId: 'k2' });
  assert.deepStrictEqual([byOwner.body.data.empId, byOwner.body.data.role], ['k2', 'owner']);
  assert.strictEqual((await kcall('POST', '/kiosk/enrolled', kioskToken, { enrollToken: byOwner.body.data.enrollToken })).status, 200);
  assert.strictEqual((await kcall('POST', '/kiosk/enrolled', kioskToken, { enrollToken: 'forged' })).status, 401);
  const after = await kcall('GET', '/kiosk/roster', kioskToken);
  assert.deepStrictEqual(after.body.data.filter((e) => e.enrolledHere).map((e) => e.empId), ['k1', 'k2']);
  // Nothing face-like is stored on the server.
  assert.strictEqual(await forOrg(org._id).FaceProfile.countDocuments({}), 0);
});

test('kiosk: scan → in, repeat within 2 min → none, later → out; duplicate clientRef; not enrolled refused', async () => {
  const scan = (empId, timestamp, clientRef) => kcall('POST', '/kiosk/punch', kioskToken, { empId, timestamp, similarity: 0.9, liveness: 'PASSED', clientRef });
  const a = await scan('k1', T_IN, 'c1');
  assert.deepStrictEqual([a.body.data.action, a.body.data.name, a.body.data.time], ['in', 'Ravi', '09:00:00']);
  assert.strictEqual((await scan('k1', T_AGAIN, 'c2')).body.data.action, 'none');
  const dup = await scan('k1', T_IN, 'c1');
  assert.deepStrictEqual([dup.body.data.action, dup.body.data.duplicate], ['in', true]);
  const out = await scan('k1', T_OUT, 'c3');
  assert.deepStrictEqual([out.body.data.action, out.body.data.hoursWorked], ['out', 9]);
  assert.strictEqual((await kcall('POST', '/kiosk/punch', kioskToken, { empId: 'k1', timestamp: T_OUT, liveness: 'FAILED', clientRef: 'c4' })).status, 422);
  const notHere = await scan('own', T_IN, 'c5');
  assert.deepStrictEqual([notHere.status, notHere.body.error], [403, 'NOT_ENROLLED_HERE']);
  const db = forOrg(org._id);
  const day = await db.AttendanceDay.findOne({ empId: 'k1', date: '2026-11-02' }).lean();
  assert.deepStrictEqual([day.checkIn, day.checkOut, day.mode], ['09:00:00', '18:00:00', 'mobile-office']);
  const p = await db.Punch.findOne({ empId: 'k1', eventType: 'in' }).lean();
  assert.deepStrictEqual([p.source, p.deviceId, p.location.lat], ['kiosk', kioskId, 26.9]);
});

test('kiosk: offline batch replays in time order and skips re-sends', async () => {
  const rec = (timestamp, clientRef) => ({ empId: 'k2', timestamp, similarity: 0.88, liveness: 'PASSED', clientRef });
  const b = await kcall('POST', '/kiosk/punch/batch', kioskToken, { records: [rec('2026-11-03T12:30:00.000Z', 'b2'), rec('2026-11-03T03:30:00.000Z', 'b1')] });
  assert.deepStrictEqual([b.body.data.synced, b.body.data.skipped, b.body.data.failed], [2, 0, 0]);
  const again = await kcall('POST', '/kiosk/punch/batch', kioskToken, { records: [rec('2026-11-03T03:30:00.000Z', 'b1'), rec('2026-11-03T12:30:00.000Z', 'b2')] });
  assert.deepStrictEqual([again.body.data.synced, again.body.data.skipped], [0, 2]);
  const day = await forOrg(org._id).AttendanceDay.findOne({ empId: 'k2', date: '2026-11-03' }).lean();
  assert.deepStrictEqual([day.checkIn, day.checkOut], ['09:00:00', '18:00:00']);
});

test('excel export: Summary, Daily and Leave sheets with typed numbers; Employee ID kept as text', async () => {
  const link = await client.get('/api/v1/apk/reports/attendance/link', { token: owner, query: { month: '2026-11', format: 'xlsx' } });
  assert.match(link.body.data.url, /\/api\/v1\/reports\/attendance\.xlsx\?t=/);
  const res = await fetch(link.body.data.url.replace('https://example.test/cloud', srv.url));
  assert.strictEqual(res.status, 200);
  assert.match(res.headers.get('content-type'), /spreadsheetml/);
  assert.match(res.headers.get('content-disposition'), /attendance-KIOS23-2026-11\.xlsx/);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.from(await res.arrayBuffer()));
  assert.deepStrictEqual(wb.worksheets.map((w) => w.name), ['Summary', 'Daily', 'Leave']);
  const sum = wb.getWorksheet('Summary');
  const header = sum.getRow(1).values.slice(1);
  assert.deepStrictEqual(header.slice(0, 5), ['Employee ID', 'Name', 'Department', 'Shift', 'Present']);
  const ravi = sum.getRows(2, sum.rowCount - 1).find((r) => r.getCell(2).value === 'Ravi');
  const cell = (name) => ravi.getCell(header.indexOf(name) + 1).value;
  assert.strictEqual(cell('Employee ID'), '0012');
  assert.deepStrictEqual([cell('Present'), cell('Net hours'), cell('Late days'), cell('Late minutes')], [1, 8.5, 1, 60]);
  const daily = wb.getWorksheet('Daily');
  const dh = daily.getRow(1).values.slice(1);
  const d1 = daily.getRow(2);
  const dc = (name) => d1.getCell(dh.indexOf(name) + 1).value;
  assert.deepStrictEqual([dc('Date'), dc('Employee ID'), dc('Check-in'), dc('Check-out'), dc('Net minutes'), dc('Day status')], ['2026-11-02', '0012', '09:00', '18:00', 510, 'present']);
  // The CSV link of the same month has the same number of day rows.
  const csvLink = await client.get('/api/v1/apk/reports/attendance/link', { token: owner, query: { month: '2026-11' } });
  const csv = await (await fetch(csvLink.body.data.url.replace('https://example.test/cloud', srv.url))).text();
  assert.strictEqual(csv.trim().split('\r\n').length - 1, daily.rowCount - 1);
});

test('kiosk: revoke → token stops working with KIOSK_REVOKED; markers removed', async () => {
  assert.strictEqual((await client.del(`/api/v1/apk/kiosks/${kioskId}`, { token: owner })).body.data.status, 'revoked');
  const r = await kcall('GET', '/kiosk/roster', kioskToken);
  assert.deepStrictEqual([r.status, r.body.error], [401, 'KIOSK_REVOKED']);
  assert.strictEqual(await forOrg(org._id).KioskEnrolment.countDocuments({}), 0);
  assert.deepStrictEqual((await client.get('/api/v1/apk/kiosks', { token: owner })).body.data, []);
});
