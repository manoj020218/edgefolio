import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { App as CapApp } from '@capacitor/app';
import { Check, Loader2, ScanFace, UserPlus, LogOut, ArrowLeft, WifiOff, Trash2 } from 'lucide-react';
import { FaceLiveness, cosineSimilarity, matchesFace } from '@jenix/cap-face-liveness';
import { ApiError } from '../../lib/api';
import {
  wipeKiosk, getFaces, saveFace, removeFace, fetchRoster, enrollAuth, confirmEnrolled, removeEnrolled,
  sendPunch, flushPunches, pendingPunches, isRevoked, newClientRef,
  type KioskData, type KioskFaces, type PunchResult, type RosterEntry,
} from '../../lib/kiosk';

const MIN_MARGIN = 0.08;   // best match must beat the second best by this much (1:N rule)

const CAPTURE_ERRORS: Record<string, string> = {
  PERMISSION_DENIED: 'Camera permission is required.',
  LIVENESS_TIMEOUT: 'We could not see a blink. Look at the camera, blink twice and try again.',
  EMBEDDING_FAILED: 'We could not capture the face clearly. Hold still in good light and try again.',
  MODEL_MISSING: 'Face recognition is not set up on this build yet.',
  CANCELLED: 'Cancelled.',
};
function captureMessage(err: unknown): string {
  const code = (err as { code?: string })?.code;
  return (code && CAPTURE_ERRORS[code]) || 'Face capture failed.';
}

type View =
  | { k: 'home' }
  | { k: 'busy'; text: string }
  | { k: 'result'; tone: 'ok' | 'warn' | 'bad'; title: string; line?: string }
  | { k: 'enrol' }
  | { k: 'staff' }
  | { k: 'exit' };

interface Props {
  kiosk: KioskData;
  onExit: () => void;   // data already wiped (exit or revoked) -> back to setup
}

// Full-screen shared attendance phone. No employee login; 1:N face match against templates stored on this phone.
export default function KioskPage({ kiosk, onExit }: Props) {
  const [view, setView] = useState<View>({ k: 'home' });
  const [now, setNow] = useState(new Date());
  const [pending, setPending] = useState(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const refreshPending = useCallback(async () => setPending(await pendingPunches()), []);

  const handleRevoked = useCallback(async () => { await wipeKiosk(); onExit(); }, [onExit]);

  const flush = useCallback(async () => {
    const ok = await flushPunches();
    await refreshPending();
    if (!ok) await handleRevoked();
  }, [refreshPending, handleRevoked]);

  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 15000);
    void flush();
    const f = setInterval(() => void flush(), 30000);
    const sub = CapApp.addListener('appStateChange', ({ isActive }) => { if (isActive) void flush(); });
    // Best effort: keep the screen on (no extra native plugin; ignored where unsupported).
    let lock: { release: () => Promise<void> } | null = null;
    try { void navigator.wakeLock?.request('screen').then((l) => { lock = l; }).catch(() => undefined); } catch { /* ignore */ }
    return () => {
      clearInterval(t); clearInterval(f);
      void sub.then((s) => s.remove()).catch(() => undefined);
      void lock?.release().catch(() => undefined);
    };
  }, [flush]);

  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  function showResult(r: Extract<View, { k: 'result' }>, ms = 4000) {
    setView(r);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setView({ k: 'home' }), ms);
  }

  async function mark() {
    setView({ k: 'busy', text: 'Opening camera…' });
    try {
      const faces = await getFaces();
      const ids = Object.keys(faces);
      if (ids.length === 0) { showResult({ k: 'result', tone: 'warn', title: 'No staff enrolled yet', line: 'Tap "Enrol staff" below to add faces.' }, 5000); return; }

      let captured;
      try {
        captured = await FaceLiveness.capture({ timeoutMs: 40000 });
      } catch (err) {
        const code = (err as { code?: string })?.code;
        if (code === 'CANCELLED') { setView({ k: 'home' }); return; }
        showResult({ k: 'result', tone: 'warn', title: 'Try again', line: captureMessage(err) }, 3500);
        return;
      }

      const scored = ids.map((id) => ({ id, sim: cosineSimilarity(captured.embedding, faces[id].embedding) })).sort((a, b) => b.sim - a.sim);
      const best = scored[0];
      const second = scored[1];
      const clear = matchesFace(captured.embedding, faces[best.id].embedding) && (!second || best.sim - second.sim >= MIN_MARGIN);
      if (!clear) { showResult({ k: 'result', tone: 'warn', title: 'Not sure who you are', line: 'Try again, looking straight at the camera.' }, 3500); return; }

      setView({ k: 'busy', text: 'Marking attendance…' });
      const name = faces[best.id].name;
      const rec = { empId: best.id, timestamp: new Date().toISOString(), similarity: best.sim, liveness: 'PASSED' as const, clientRef: newClientRef() };
      let res: PunchResult | null;
      try {
        res = await sendPunch(rec);
      } catch (err) {
        if (isRevoked(err)) { await handleRevoked(); return; }
        showResult({ k: 'result', tone: 'bad', title: `Hello ${name}`, line: err instanceof Error ? err.message : 'Could not record attendance.' }, 5000);
        return;
      }
      await refreshPending();
      if (!res) { showResult({ k: 'result', tone: 'warn', title: `Hello ${name}`, line: 'Saved — will send when online' }); return; }
      const who = res.name || name;
      const time = res.time ? res.time.slice(0, 5) : '';   // server sends local HH:MM:SS
      if (res.action === 'in') showResult({ k: 'result', tone: 'ok', title: `Hello ${who}`, line: `Checked in ${time}` });
      else if (res.action === 'out') showResult({ k: 'result', tone: 'ok', title: `Goodbye ${who}`, line: `Checked out ${time}${res.hoursWorked != null ? ` · ${res.hoursWorked} h` : ''}` });
      else showResult({ k: 'result', tone: 'ok', title: `Hello ${who}`, line: 'Already marked' });
    } catch {
      showResult({ k: 'result', tone: 'bad', title: 'Something went wrong', line: 'Please try again.' }, 3500);
    }
  }

  const shell = 'animate-enter flex min-h-full flex-col px-6 py-8';

  if (view.k === 'enrol') return <EnrolView onClose={() => setView({ k: 'home' })} onRevoked={handleRevoked} />;
  if (view.k === 'staff') return <StaffView onClose={() => setView({ k: 'home' })} onRevoked={handleRevoked} />;
  if (view.k === 'exit') return <ExitView onClose={() => setView({ k: 'home' })} onExited={async () => { await wipeKiosk(); onExit(); }} onRevoked={handleRevoked} />;

  if (view.k === 'busy') {
    return (
      <div className="flex min-h-full flex-col items-center justify-center px-6 text-center">
        <Loader2 size={40} className="animate-spin text-brand-400" />
        <p className="mt-5 text-base font-semibold text-slate-100">{view.text}</p>
      </div>
    );
  }

  if (view.k === 'result') {
    const color = view.tone === 'ok' ? 'bg-success' : view.tone === 'warn' ? 'bg-amber-500' : 'bg-danger';
    return (
      <div className="animate-enter flex min-h-full flex-col items-center justify-center px-6 text-center" onClick={() => setView({ k: 'home' })}>
        <div className={`flex h-20 w-20 items-center justify-center rounded-full ${color}`}>
          {view.tone === 'ok' ? <Check size={40} className="text-white" strokeWidth={3} /> : <span className="text-4xl font-bold text-white">!</span>}
        </div>
        <p className="mt-6 text-2xl font-extrabold text-slate-100">{view.title}</p>
        {view.line && <p className="mt-2 text-lg text-slate-300">{view.line}</p>}
      </div>
    );
  }

  return (
    <div className={shell}>
      <div className="text-center">
        <p className="text-sm font-semibold uppercase tracking-wider text-slate-400">{kiosk.companyName}</p>
        <p className="mt-6 text-6xl font-extrabold tabular-nums text-[#f4f5fb]">{now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</p>
        <p className="mt-1 text-sm text-slate-400">{now.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' })}</p>
      </div>

      <div className="flex flex-1 items-center justify-center">
        <button type="button" onClick={() => void mark()} className="btn-primary flex h-56 w-56 flex-col items-center justify-center gap-3 !rounded-full text-lg font-bold text-white shadow-glow active:scale-95">
          <ScanFace size={56} />
          Tap to mark attendance
        </button>
      </div>

      {pending > 0 && (
        <p className="mb-3 flex items-center justify-center gap-1.5 text-xs text-amber-300"><WifiOff size={13} /> {pending} waiting to send</p>
      )}
      <div className="flex gap-2">
        <button type="button" onClick={() => setView({ k: 'enrol' })} className="btn-ghost flex flex-1 items-center justify-center gap-1.5 py-2.5 text-xs"><UserPlus size={14} /> Enrol staff</button>
        <button type="button" onClick={() => setView({ k: 'staff' })} className="btn-ghost flex flex-1 items-center justify-center gap-1.5 py-2.5 text-xs">Enrolled staff</button>
        <button type="button" onClick={() => setView({ k: 'exit' })} className="btn-ghost flex flex-1 items-center justify-center gap-1.5 py-2.5 text-xs"><LogOut size={14} /> Exit</button>
      </div>
      <p className="mt-3 text-center text-[11px] text-slate-600">{kiosk.label}</p>
    </div>
  );
}

// ── Enrol staff ───────────────────────────────────────────────────────────────────────────────
function EnrolView({ onClose, onRevoked }: { onClose: () => void; onRevoked: () => void }) {
  const [admin, setAdmin] = useState(false);
  const [code, setCode] = useState('');
  const [pw, setPw] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  const [roster, setRoster] = useState<RosterEntry[] | null>(null);
  const [filter, setFilter] = useState('');

  function fail(e: unknown) {
    if (isRevoked(e)) { onRevoked(); return; }
    setMsg(e instanceof ApiError || e instanceof Error ? e.message : 'Something went wrong.');
  }

  // Capture, store the template here, then tell the cloud only that this employee is enrolled on this kiosk.
  async function captureFor(empId: string, name: string, enrollToken: string) {
    let cap;
    try { cap = await FaceLiveness.capture({ timeoutMs: 45000 }); } catch (err) { setMsg(captureMessage(err)); return; }
    // One face, one person: refuse a face that already matches someone else enrolled here.
    const existing = await getFaces();
    const clash = Object.entries(existing).find(([id, f]) => id !== empId && matchesFace(cap.embedding, f.embedding));
    if (clash) { setMsg(`This face is already enrolled here as ${clash[1].name}. Each person enrols only their own face.`); return; }
    await saveFace(empId, { embedding: cap.embedding, name, enrolledAt: new Date().toISOString() });
    try {
      await confirmEnrolled(enrollToken);
    } catch (e) {
      await removeFace(empId);
      throw e;
    }
    setOk(`${name} is enrolled on this phone.`);
    setRoster(null); setPw(''); setCode('');
  }

  async function submitSelf(e: FormEvent) {
    e.preventDefault();
    if (!code.trim() || !pw) { setMsg('Enter the employee code and password.'); return; }
    setBusy(true); setMsg(null); setOk(null);
    try {
      const r = await enrollAuth(code.trim(), pw);
      await captureFor(r.empId, r.name, r.enrollToken);
    } catch (err) { fail(err); } finally { setBusy(false); }
  }

  async function submitAdmin(e: FormEvent) {
    e.preventDefault();
    if (!code.trim() || !pw) { setMsg('Enter the owner/HR code and password.'); return; }
    setBusy(true); setMsg(null); setOk(null);
    try {
      await enrollAuth(code.trim(), pw);   // verifies the admin credential
      setRoster(await fetchRoster());
    } catch (err) { fail(err); } finally { setBusy(false); }
  }

  async function pick(r: RosterEntry) {
    setBusy(true); setMsg(null); setOk(null);
    try {
      const t = await enrollAuth(code.trim(), pw, r.empId);
      await captureFor(t.empId || r.empId, t.name || r.name, t.enrollToken);
    } catch (err) { fail(err); } finally { setBusy(false); }
  }

  const f = filter.trim().toLowerCase();
  const shown = roster?.filter((r) => !f || r.name.toLowerCase().includes(f) || r.empCode.toLowerCase().includes(f)) ?? [];

  return (
    <div className="animate-enter space-y-4 px-6 py-8">
      <button type="button" onClick={onClose} className="btn-ghost h-9 w-9 !rounded-full text-slate-200" aria-label="Back"><ArrowLeft size={16} /></button>
      <h1 className="text-xl font-extrabold text-[#f4f5fb]">Enrol staff</h1>

      {!roster && (
        <>
          <div className="glass flex gap-1 !rounded-2xl p-1">
            <button type="button" onClick={() => { setAdmin(false); setMsg(null); }} className={`flex-1 rounded-xl py-2 text-sm font-semibold ${!admin ? 'bg-brand text-white' : 'text-[#9aa0b8]'}`}>My face</button>
            <button type="button" onClick={() => { setAdmin(true); setMsg(null); }} className={`flex-1 rounded-xl py-2 text-sm font-semibold ${admin ? 'bg-brand text-white' : 'text-[#9aa0b8]'}`}>Owner / HR enrols staff</button>
          </div>
          <form onSubmit={admin ? submitAdmin : submitSelf} className="space-y-3">
            <p className="text-xs text-slate-400">{admin ? 'Sign in as owner/HR, then pick the employee.' : 'Sign in with your own employee code and password.'}</p>
            <input className="input" placeholder={admin ? 'Owner/HR employee code' : 'Employee code'} value={code} onChange={(e) => setCode(e.target.value)} autoCapitalize="characters" autoCorrect="off" />
            <input className="input" type="password" placeholder="Password" value={pw} onChange={(e) => setPw(e.target.value)} />
            <button type="submit" disabled={busy} className="btn-primary w-full py-3 text-sm disabled:opacity-50">{busy ? 'Please wait…' : admin ? 'Continue' : 'Continue and scan my face'}</button>
          </form>
        </>
      )}

      {roster && (
        <div className="space-y-2">
          <input className="input !py-2.5" placeholder="Search name or code" value={filter} onChange={(e) => setFilter(e.target.value)} />
          {shown.map((r) => (
            <button key={r.empId} type="button" disabled={busy} onClick={() => void pick(r)} className="glass flex w-full items-center justify-between px-4 py-3 text-left disabled:opacity-50">
              <span>
                <span className="block text-[14px] font-semibold text-slate-100">{r.name}</span>
                <span className="block text-xs text-slate-400">{r.empCode}{r.department ? ` · ${r.department}` : ''}</span>
              </span>
              {r.enrolledHere && <span className="text-xs text-success">enrolled</span>}
            </button>
          ))}
          {shown.length === 0 && <p className="text-sm text-slate-400">No employees found.</p>}
        </div>
      )}

      {ok && <p className="text-sm font-semibold text-success">{ok}</p>}
      {msg && <p className="text-sm text-danger">{msg}</p>}
    </div>
  );
}

// ── Enrolled staff list ───────────────────────────────────────────────────────────────────────
function StaffView({ onClose, onRevoked }: { onClose: () => void; onRevoked: () => void }) {
  const [faces, setFaces] = useState<KioskFaces | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => { void getFaces().then(setFaces); }, []);

  async function remove(empId: string, name: string) {
    if (!window.confirm(`Remove ${name} from this kiosk? They will need to enrol again.`)) return;
    setError(null);
    try {
      await removeEnrolled(empId);
    } catch (e) {
      if (isRevoked(e)) { onRevoked(); return; }
      setError(e instanceof Error ? e.message : 'Could not remove. Check the internet connection.');
      return;
    }
    await removeFace(empId);
    setFaces(await getFaces());
  }

  const list = faces ? Object.entries(faces).sort((a, b) => a[1].name.localeCompare(b[1].name)) : [];
  return (
    <div className="animate-enter space-y-3 px-6 py-8">
      <button type="button" onClick={onClose} className="btn-ghost h-9 w-9 !rounded-full text-slate-200" aria-label="Back"><ArrowLeft size={16} /></button>
      <h1 className="text-xl font-extrabold text-[#f4f5fb]">Enrolled staff</h1>
      {faces && list.length === 0 && <p className="text-sm text-slate-400">Nobody is enrolled on this phone yet.</p>}
      {list.map(([id, f]) => (
        <div key={id} className="glass flex items-center justify-between px-4 py-3">
          <span className="text-[14px] font-semibold text-slate-100">{f.name}</span>
          <button type="button" onClick={() => void remove(id, f.name)} className="btn-ghost flex items-center gap-1 px-3 py-1.5 text-xs !text-danger"><Trash2 size={13} /> Remove</button>
        </div>
      ))}
      {error && <p className="text-sm text-danger">{error}</p>}
    </div>
  );
}

// ── Exit kiosk mode (owner / HR only) ─────────────────────────────────────────────────────────
function ExitView({ onClose, onExited, onRevoked }: { onClose: () => void; onExited: () => void; onRevoked: () => void }) {
  const [code, setCode] = useState('');
  const [pw, setPw] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!code.trim() || !pw) { setMsg('Enter the owner/HR code and password.'); return; }
    setBusy(true); setMsg(null);
    try {
      const me = await enrollAuth(code.trim(), pw);
      let isAdmin = me.role === 'owner' || me.role === 'hr-admin';
      if (me.role === undefined) {
        // The server answers a normal employee's request for ANOTHER employee with an error, an admin's with a token.
        const roster = await fetchRoster();
        const other = roster.find((r) => r.empId !== me.empId);
        if (other) {
          try { await enrollAuth(code.trim(), pw, other.empId); isAdmin = true; } catch (err) { if (isRevoked(err)) { onRevoked(); return; } isAdmin = false; }
        }
      }
      if (!isAdmin) { setMsg('Only the owner or HR can exit kiosk mode.'); return; }
      onExited();
    } catch (err) {
      if (isRevoked(err)) { onRevoked(); return; }
      setMsg(err instanceof Error ? err.message : 'Could not verify. Check the internet connection.');
    } finally { setBusy(false); }
  }

  return (
    <div className="animate-enter space-y-4 px-6 py-8">
      <button type="button" onClick={onClose} className="btn-ghost h-9 w-9 !rounded-full text-slate-200" aria-label="Back"><ArrowLeft size={16} /></button>
      <h1 className="text-xl font-extrabold text-[#f4f5fb]">Exit kiosk mode</h1>
      <p className="text-xs text-slate-400">Owner or HR sign-in required. This erases the saved faces and pairing from this phone.</p>
      <form onSubmit={submit} className="space-y-3">
        <input className="input" placeholder="Owner/HR employee code" value={code} onChange={(e) => setCode(e.target.value)} autoCapitalize="characters" autoCorrect="off" />
        <input className="input" type="password" placeholder="Password" value={pw} onChange={(e) => setPw(e.target.value)} />
        {msg && <p className="text-sm text-danger">{msg}</p>}
        <button type="submit" disabled={busy} className="btn-primary w-full py-3 text-sm disabled:opacity-50">{busy ? 'Checking…' : 'Exit kiosk mode'}</button>
      </form>
    </div>
  );
}
