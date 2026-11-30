import { useState, type FormEvent } from 'react';
import { ArrowLeft } from 'lucide-react';
import { Location } from '@jenix/cap-location';
import { pairKiosk, type KioskData } from '../../lib/kiosk';
import { ApiError } from '../../lib/api';

interface Props {
  onPaired: (k: KioskData) => void;
  onBack: () => void;
}

function deviceName(): string {
  const m = /Android [\d.]+; ([^;)]+?)(?: Build|\)|;)/.exec(navigator.userAgent);
  return (m?.[1] || 'Android phone').trim().slice(0, 60);
}

// Optional: the kiosk's location is saved with every punch it records. Pairing works without it.
async function tryLocation(): Promise<{ lat: number; lon: number; accuracy?: number } | undefined> {
  try {
    const perm = await Location.checkPermissions();
    if (perm.location !== 'granted') {
      const req = await Location.requestPermissions();
      if (req.location !== 'granted') return undefined;
    }
    const loc = (await Location.getCurrentLocation()) as { latitude?: number; longitude?: number; accuracy?: number };
    if (loc.latitude == null || loc.longitude == null) return undefined;
    return { lat: loc.latitude, lon: loc.longitude, accuracy: loc.accuracy };
  } catch {
    return undefined;
  }
}

// Setup screen for a shared attendance phone: company code + the 6-digit code from Admin -> Company -> Kiosk phones.
export default function KioskPairPage({ onPaired, onBack }: Props) {
  const [org, setOrg] = useState('');
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    const o = org.trim().toUpperCase();
    if (!/^[A-Z0-9]{6}$/.test(o)) { setError('Enter the 6-character company code.'); return; }
    if (!/^\d{6}$/.test(pin)) { setError('Enter the 6-digit pairing code.'); return; }
    setBusy(true);
    try {
      const location = await tryLocation();
      const k = await pairKiosk(o, pin, deviceName(), location);
      onPaired(k);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'RATE_LIMITED') setError('Too many wrong codes. Wait a few minutes and try again.');
      else setError(err instanceof Error ? err.message : 'Could not pair this phone.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="animate-enter flex min-h-full flex-col justify-center px-6 py-10">
      <button type="button" onClick={onBack} className="btn-ghost mb-6 h-9 w-9 self-start !rounded-full text-slate-200" aria-label="Back"><ArrowLeft size={16} /></button>
      <h1 className="mb-1.5 text-2xl font-extrabold text-[#f4f5fb]">Set up attendance kiosk</h1>
      <p className="mb-6 text-[13px] leading-relaxed text-[#9aa0b8]">
        This phone will stay at the entrance so staff can mark attendance with their face. Ask your HR/admin for the pairing code (Company &rarr; Kiosk phones).
      </p>
      <form onSubmit={submit} className="space-y-4">
        <div>
          <label className="label-caps mb-1.5 ml-1 block" htmlFor="korg">Company code</label>
          <input id="korg" className="input font-mono text-lg uppercase tracking-widest" placeholder="ABC123" maxLength={6}
            value={org} onChange={(e) => setOrg(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''))} autoCapitalize="characters" autoCorrect="off" />
        </div>
        <div>
          <label className="label-caps mb-1.5 ml-1 block" htmlFor="kpin">Pairing code</label>
          <input id="kpin" className="input font-mono text-lg tracking-[0.3em]" placeholder="123456" maxLength={6} inputMode="numeric"
            value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))} />
        </div>
        <p className="text-xs text-slate-500">If you allow location, punches from this kiosk are recorded with this place.</p>
        {error && <p className="text-sm text-danger">{error}</p>}
        <button type="submit" disabled={busy} className="w-full btn-primary py-3.5 text-[15px] disabled:opacity-50">{busy ? 'Pairing…' : 'Pair this phone'}</button>
      </form>
    </div>
  );
}
