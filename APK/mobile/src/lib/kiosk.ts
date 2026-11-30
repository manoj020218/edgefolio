import axios from 'axios';
import { Preferences } from '@capacitor/preferences';
import { CLOUD_BASE_URL, ApiError, type ApiEnvelope } from './api';

// Kiosk phone = a shared company phone paired by an admin. It has no employee login; every call
// carries X-Kiosk-Token (and never the employee bearer token). Face templates stay on this phone.
const KIOSK_KEY = 'ef_kiosk';
const FACES_KEY = 'ef_kiosk_faces';
const QUEUE_KEY = 'ef_kiosk_queue';

export interface KioskData {
  kioskToken: string;
  kioskId: string;
  orgCode: string;
  companyName: string;
  label: string;
}

export interface KioskFace { embedding: number[]; name: string; enrolledAt: string }
export type KioskFaces = Record<string, KioskFace>;

export interface RosterEntry { empId: string; empCode: string; name: string; department: string | null; enrolledHere: boolean }

export interface PunchRecord {
  empId: string;
  timestamp: string;
  similarity: number;
  liveness: 'PASSED';
  clientRef: string;
}

export interface PunchResult {
  action: 'in' | 'out' | 'none';
  name?: string;
  time?: string;
  hoursWorked?: number;
  alreadyMarked?: boolean;
  duplicate?: boolean;
}

let cached: KioskData | null | undefined;

export async function getKiosk(): Promise<KioskData | null> {
  if (cached !== undefined) return cached;
  const { value } = await Preferences.get({ key: KIOSK_KEY });
  try { cached = value ? (JSON.parse(value) as KioskData) : null; } catch { cached = null; }
  return cached;
}

export async function saveKiosk(k: KioskData): Promise<void> {
  cached = k;
  await Preferences.set({ key: KIOSK_KEY, value: JSON.stringify(k) });
}

// Leave kiosk mode: forget the pairing, every stored face template and any unsent punches.
export async function wipeKiosk(): Promise<void> {
  cached = null;
  await Preferences.remove({ key: KIOSK_KEY });
  await Preferences.remove({ key: FACES_KEY });
  await Preferences.remove({ key: QUEUE_KEY });
}

export async function getFaces(): Promise<KioskFaces> {
  const { value } = await Preferences.get({ key: FACES_KEY });
  try { return value ? (JSON.parse(value) as KioskFaces) : {}; } catch { return {}; }
}

async function putFaces(f: KioskFaces): Promise<void> {
  await Preferences.set({ key: FACES_KEY, value: JSON.stringify(f) });
}

export async function saveFace(empId: string, face: KioskFace): Promise<void> {
  const f = await getFaces();
  f[empId] = face;
  await putFaces(f);
}

export async function removeFace(empId: string): Promise<void> {
  const f = await getFaces();
  delete f[empId];
  await putFaces(f);
}

export function newClientRef(): string {
  return crypto.randomUUID();
}

// Own axios call: no employee bearer token, no X-Org-Code (the kiosk token carries the company).
async function call<T>(method: 'get' | 'post' | 'delete', path: string, body?: unknown): Promise<T> {
  const k = await getKiosk();
  const res = await axios.request<ApiEnvelope<T>>({
    method,
    url: `${CLOUD_BASE_URL}/apk${path}`,
    data: body,
    headers: k ? { 'X-Kiosk-Token': k.kioskToken } : {},
    validateStatus: () => true,
    timeout: 30000,
  });
  const env = res.data;
  if (!env || typeof env !== 'object' || !('ok' in env)) throw new Error('Could not reach EdgeFolio Cloud');
  if (!env.ok) {
    throw new ApiError(env.error ?? 'ERROR', env.message ?? env.error ?? 'Request failed');
  }
  return env.data as T;
}

export function isRevoked(e: unknown): boolean {
  return e instanceof ApiError && e.code === 'KIOSK_REVOKED';
}
// A network failure (no server answer at all) as opposed to a server rejection.
export function isNetworkError(e: unknown): boolean {
  return !(e instanceof ApiError);
}

export async function pairKiosk(
  orgCode: string,
  pairingCode: string,
  deviceName: string,
  location?: { lat: number; lon: number; accuracy?: number },
): Promise<KioskData> {
  const res = await axios.post<ApiEnvelope<KioskData>>(
    `${CLOUD_BASE_URL}/apk/kiosk/pair`,
    { orgCode, pairingCode, deviceName, location },
    { validateStatus: () => true, timeout: 30000 },
  );
  const env = res.data;
  if (!env?.ok) throw new ApiError(env?.error ?? 'ERROR', env?.message ?? env?.error ?? 'Could not reach EdgeFolio Cloud');
  const d = env.data as KioskData;
  const k: KioskData = { kioskToken: d.kioskToken, kioskId: d.kioskId, orgCode: d.orgCode || orgCode, companyName: d.companyName, label: d.label };
  await saveKiosk(k);
  return k;
}

export const fetchRoster = () => call<RosterEntry[]>('get', '/kiosk/roster');

export const enrollAuth = (empCode: string, password: string, forEmpId?: string) =>
  call<{ empId: string; name: string; enrollToken: string; role?: string }>('post', '/kiosk/enroll-auth', { empCode, password, forEmpId });

export const confirmEnrolled = (enrollToken: string) => call<unknown>('post', '/kiosk/enrolled', { enrollToken });
export const removeEnrolled = (empId: string) => call<unknown>('delete', `/kiosk/enrolled/${empId}`);

// ── Punch + offline queue ─────────────────────────────────────────────────────────────────────
async function readQueue(): Promise<PunchRecord[]> {
  const { value } = await Preferences.get({ key: QUEUE_KEY });
  try { return value ? (JSON.parse(value) as PunchRecord[]) : []; } catch { return []; }
}
async function writeQueue(q: PunchRecord[]): Promise<void> {
  await Preferences.set({ key: QUEUE_KEY, value: JSON.stringify(q) });
}
export async function pendingPunches(): Promise<number> {
  return (await readQueue()).length;
}

// Online: the server's answer. No connection: saved to the queue, returns null.
export async function sendPunch(r: PunchRecord): Promise<PunchResult | null> {
  try {
    return await call<PunchResult>('post', '/kiosk/punch', r);
  } catch (e) {
    if (isNetworkError(e)) {
      const q = await readQueue();
      q.push(r);
      await writeQueue(q);
      return null;
    }
    throw e;
  }
}

let flushing = false;
// Replays queued punches in order, up to 500 per call. Returns false when revoked.
export async function flushPunches(): Promise<boolean> {
  if (flushing) return true;
  flushing = true;
  try {
    for (;;) {
      const q = await readQueue();
      if (q.length === 0) return true;
      const batch = q.slice(0, 500);
      await call<{ synced: number; skipped: number; failed: number }>('post', '/kiosk/punch/batch', { records: batch });
      const refs = new Set(batch.map((b) => b.clientRef));
      await writeQueue((await readQueue()).filter((x) => !refs.has(x.clientRef)));
    }
  } catch (e) {
    return !isRevoked(e); // offline or other error: try again later
  } finally {
    flushing = false;
  }
}
