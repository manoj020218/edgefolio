import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowLeft, Plus, Smartphone, Trash2, RefreshCw } from 'lucide-react';
import { apiGet, apiPost, apiDelete, ApiError } from '../../lib/api';
import { formatDateTime } from '../../lib/format';

interface Kiosk {
  id: string;
  label: string;
  status: 'pending' | 'active' | 'revoked';
  deviceName: string | null;
  pairedAt: string | null;
  lastSeenAt: string | null;
  enrolledCount: number;
}

interface Code { id: string; label: string; pairingCode: string; expiresAt: string }

// Owner/HR: shared attendance phones. Pair a phone with a 6-digit code; staff enrol their own face on it.
export default function KioskPhonesPage() {
  const navigate = useNavigate();
  const [rows, setRows] = useState<Kiosk[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [label, setLabel] = useState('');
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState<Code | null>(null);

  async function load() {
    try {
      const list = await apiGet<Kiosk[]>('/kiosks');
      setRows(list.filter((k) => k.status !== 'revoked'));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not load kiosk phones.');
    }
  }
  useEffect(() => { void load(); }, []);

  async function add() {
    const name = label.trim();
    if (!name) { setError('Give this phone a name, e.g. Front gate.'); return; }
    setBusy(true);
    setError(null);
    try {
      const r = await apiPost<Code>('/kiosks', { label: name });
      setCode({ ...r, label: r.label || name });
      setLabel('');
      setAdding(false);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not add the kiosk.');
    } finally {
      setBusy(false);
    }
  }

  async function newCode(k: Kiosk) {
    setBusy(true);
    setError(null);
    try {
      const r = await apiPost<Code>(`/kiosks/${k.id}/new-code`);
      setCode({ ...r, id: k.id, label: k.label });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not create a new code.');
    } finally {
      setBusy(false);
    }
  }

  async function revoke(k: Kiosk) {
    if (!window.confirm(`Remove "${k.label}"? That phone stops working as a kiosk and its saved faces are erased the next time it connects.`)) return;
    setBusy(true);
    setError(null);
    try {
      await apiDelete(`/kiosks/${k.id}`);
      if (code?.id === k.id) setCode(null);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not remove the kiosk.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="animate-enter space-y-4 px-5 py-6">
      <div className="flex items-center gap-3">
        <button type="button" onClick={() => navigate(-1)} className="btn-ghost h-9 w-9 !rounded-full text-slate-200" aria-label="Back"><ArrowLeft size={16} /></button>
        <h1 className="text-lg font-extrabold text-[#f4f5fb]">Kiosk phones</h1>
      </div>
      <p className="text-xs text-slate-400">
        A kiosk is a shared phone kept at the entrance. Staff look at it to mark attendance. Face signatures stay on that phone only.
      </p>

      {code && (
        <div className="rounded-4xl bg-brand p-[1.5px] shadow-glow">
          <div className="rounded-[26.5px] bg-[#0d0f18]/95 p-5 text-center">
            <p className="label-caps">Pairing code for {code.label}</p>
            <p className="my-2 font-mono text-5xl font-extrabold tracking-[0.2em] text-gradient">{code.pairingCode}</p>
            <p className="text-xs text-slate-400">Valid for 10 minutes{code.expiresAt ? ` (until ${formatDateTime(code.expiresAt)})` : ''}.</p>
            <ol className="mt-3 list-decimal space-y-1 pl-5 text-left text-xs text-slate-300">
              <li>Install EdgeFolio on the shared phone and open it.</li>
              <li>On the first screen tap <b className="text-slate-100">Set up this phone as an attendance kiosk</b>.</li>
              <li>Enter the company code and this pairing code.</li>
            </ol>
            <button type="button" onClick={() => setCode(null)} className="btn-ghost mt-3 w-full py-2 text-sm">Done</button>
          </div>
        </div>
      )}

      {adding ? (
        <div className="glass space-y-3 p-4">
          <label className="label-caps" htmlFor="klabel">Name for this phone</label>
          <input id="klabel" className="input !py-2.5" placeholder="Front gate" maxLength={40} value={label} onChange={(e) => setLabel(e.target.value)} autoFocus />
          <div className="flex gap-2">
            <button type="button" onClick={() => { setAdding(false); setError(null); }} className="btn-ghost flex-1 py-2.5 text-sm">Cancel</button>
            <button type="button" disabled={busy} onClick={() => void add()} className="btn-primary flex-1 py-2.5 text-sm disabled:opacity-50">{busy ? 'Adding…' : 'Get pairing code'}</button>
          </div>
        </div>
      ) : (
        <button type="button" onClick={() => { setAdding(true); setCode(null); setError(null); }} className="btn-primary flex w-full items-center justify-center gap-2 py-3 text-sm">
          <Plus size={16} /> Add kiosk
        </button>
      )}

      {error && <p className="text-sm text-danger">{error}</p>}
      {!rows && !error && <p className="text-slate-400">Loading…</p>}
      {rows && rows.length === 0 && <p className="text-sm text-slate-400">No kiosk phones yet.</p>}

      {rows?.map((k) => (
        <div key={k.id} className="glass space-y-2 p-4">
          <div className="flex items-start gap-3">
            <span className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-full bg-amber-500/20 text-amber-300"><Smartphone size={16} /></span>
            <div className="min-w-0 flex-1">
              <p className="truncate text-[14px] font-semibold text-slate-100">{k.label}</p>
              {k.status === 'pending' ? (
                <p className="text-xs text-amber-300">Waiting to be paired</p>
              ) : (
                <p className="text-xs text-slate-400">
                  {k.deviceName || 'Phone'} · {k.enrolledCount} enrolled
                  {k.lastSeenAt ? ` · seen ${formatDateTime(k.lastSeenAt)}` : ''}
                </p>
              )}
            </div>
          </div>
          <div className="flex gap-2">
            {k.status === 'pending' && (
              <button type="button" disabled={busy} onClick={() => void newCode(k)} className="btn-ghost flex flex-1 items-center justify-center gap-1.5 py-2 text-xs disabled:opacity-50">
                <RefreshCw size={13} /> New code
              </button>
            )}
            <button type="button" disabled={busy} onClick={() => void revoke(k)} className="btn-ghost flex flex-1 items-center justify-center gap-1.5 py-2 text-xs !text-danger disabled:opacity-50">
              <Trash2 size={13} /> Remove
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}
