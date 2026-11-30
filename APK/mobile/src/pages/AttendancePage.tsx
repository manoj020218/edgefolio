import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Check, Loader2, MapPin } from 'lucide-react';
import { FaceLiveness, cosineSimilarity, matchesFace } from '@jenix/cap-face-liveness';
import { Location } from '@jenix/cap-location';
import { apiGet, apiPost, apiDelete, ApiError, isCloudModeSync, cachedOrgCodeSync } from '../lib/api';
import { getLocalTemplate, saveLocalTemplate } from '../lib/faceStore';
import { formatDateTime } from '../lib/format';
import { useAuth } from '../lib/auth';
import { enqueue } from '../lib/offlineQueue';
import { celebrate } from '../lib/feedback';

interface Props {
  workType: 'tour' | 'wfh' | 'office';
  onBack: () => void;
}

interface EmbeddingResponse {
  empId: string;
  embedding: number[];
  updatedAt: string;
}

interface AttendanceResponse {
  eventId?: string;
  alreadyMarked: boolean;
  checkedInAt?: string;
}

type Step =
  | { kind: 'idle' }
  | { kind: 'checking-face' }
  | { kind: 'locating' }
  | { kind: 'submitting' }
  | { kind: 'done'; alreadyMarked: boolean; offline: boolean }
  | { kind: 'not-enrolled' }
  | { kind: 'on-other-phone' }
  | { kind: 'error'; message: string; soft?: boolean };

// Mirrors APK/android's AttendanceViewModel.onCapturedFrame flow: fetch reference
// embedding → native liveness+embedding capture → cosine match → GPS → POST.
export default function AttendancePage({ workType, onBack }: Props) {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [step, setStep] = useState<Step>({ kind: 'idle' });
  const [recapture, setRecapture] = useState<{ busy: boolean; msg: string | null }>({ busy: false, msg: null });

  // TEMPLATE_ON_DEVICE: the face was set up on another phone — ask HR for a re-capture on this one.
  async function requestRecapture() {
    setRecapture({ busy: true, msg: null });
    try {
      await apiPost('/faces/recapture-request', { reason: 'Changed phone' });
      setRecapture({ busy: false, msg: 'Request sent to HR. You will get a notification when they decide, then set up Face ID here.' });
    } catch (err) {
      if (err instanceof ApiError && err.code === 'REQUEST_OPEN') {
        setRecapture({ busy: false, msg: 'A re-capture request is already open. Wait for HR to decide, then set up Face ID here.' });
      } else {
        setRecapture({ busy: false, msg: err instanceof ApiError ? err.message : 'Could not send the request.' });
      }
    }
  }

  // Open the camera the instant this screen mounts — Home's "Mark Attendance"
  // tap is the user's intent to start, a second "Start Face Check" tap here
  // was pure friction with no permission-priming or business logic riding on
  // it. useEffect (not called inline) so a re-render never re-triggers it.
  useEffect(() => {
    void handleStart();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Cloud mode: the template lives on this phone. Missing locally -> ask the server once
  // (legacy 1.0.45 enrolments still hold one: move it to the phone, then delete it server-side).
  // LAN/EDGE mode: unchanged, the company PC holds the template.
  async function loadReference(empId: string): Promise<EmbeddingResponse> {
    const cloud = isCloudModeSync();
    const org = cachedOrgCodeSync();
    if (cloud && org) {
      const local = await getLocalTemplate(org, empId);
      if (local) return { empId, embedding: local.embedding, updatedAt: local.enrolledAt };
    }
    try {
      const ref = await apiGet<EmbeddingResponse>(`/faces/${empId}/embedding`);
      if (cloud && org && Array.isArray(ref.embedding) && ref.embedding.length > 0) {
        await saveLocalTemplate(org, empId, ref.embedding);
        await apiDelete('/faces/self/embedding').catch(() => undefined);
      }
      return ref;
    } catch (err) {
      if (err instanceof ApiError && err.code === 'NOT_ENROLLED') throw { notEnrolled: true };
      if (err instanceof ApiError && err.code === 'TEMPLATE_ON_DEVICE') throw { onOtherPhone: true };
      throw new Error('Could not load your enrolled face data.');
    }
  }

  async function handleStart() {
    if (!user) return;

    try {
      setStep({ kind: 'checking-face' });
      const reference = await loadReference(user.empId);

      const captured = await FaceLiveness.capture({ timeoutMs: 40000, referenceEmbedding: reference.embedding }).catch((err) => {
        const code = (err as { code?: string })?.code;
        const messages: Record<string, string> = {
          PERMISSION_DENIED: 'Camera permission is required to mark attendance.',
          LIVENESS_TIMEOUT: 'We could not see a blink. Look at the camera, blink twice, and we will try again.',
          EMBEDDING_FAILED: 'We could not capture your face clearly. Hold the phone at eye level and try again.',
          MODEL_MISSING: 'Face recognition isn’t set up on this build yet.',
          CANCELLED: 'Cancelled.',
        };
        if (code === 'LIVENESS_TIMEOUT') throw { soft: messages.LIVENESS_TIMEOUT };
        throw new Error((code && messages[code]) || 'Face capture failed.');
      });

      const similarity = cosineSimilarity(captured.embedding, reference.embedding);
      if (!matchesFace(captured.embedding, reference.embedding)) {
        // The camera screen already coached and retried several times; keep this gentle (amber, not red).
        setStep({ kind: 'error', soft: true, message: `Almost there (${Math.round(similarity * 100)}% match). Try in good light, holding the phone at eye level.` });
        return;
      }

      setStep({ kind: 'locating' });
      const permStatus = await Location.checkPermissions();
      if (permStatus.location !== 'granted') {
        const requested = await Location.requestPermissions();
        if (requested.location !== 'granted') {
          setStep({ kind: 'error', message: 'Location permission is required to mark attendance.' });
          return;
        }
      }
      // cap-location's getCurrentLocation() is loosely typed (Record<string, unknown>)
      // on the plugin side — narrow it here rather than in the shared plugin.
      const loc = (await Location.getCurrentLocation()) as {
        latitude?: number;
        longitude?: number;
        accuracy?: number;
      };
      if (loc.latitude == null || loc.longitude == null) {
        setStep({ kind: 'error', message: 'GPS unavailable. Enable location and retry.' });
        return;
      }

      setStep({ kind: 'submitting' });
      const timestamp = new Date().toISOString();
      const attendancePayload = {
        empId: user.empId,
        workType,
        timestamp,
        similarity,
        liveness: 'PASSED' as const,
        location: { lat: loc.latitude, lon: loc.longitude, accuracy: loc.accuracy },
      };
      try {
        const res = await apiPost<AttendanceResponse>('/attendance', attendancePayload);
        setStep({ kind: 'done', alreadyMarked: res.alreadyMarked, offline: false });
      } catch (submitErr) {
        if (submitErr instanceof ApiError) throw submitErr; // a real rejection from a reachable EDGE — handled below
        // Not an ApiError — the request never reached EDGE at all (its PC is
        // off, out of wifi range, or the app's closed). Face + GPS already
        // succeeded fully offline (no network needed for either) — save this
        // the same way rather than losing the capture and making the user
        // redo it; NetworkStatusProvider replays it once EDGE answers again.
        await enqueue({ kind: 'checkin', id: crypto.randomUUID(), queuedAt: timestamp, payload: attendancePayload });
        setStep({ kind: 'done', alreadyMarked: false, offline: true });
      }
    } catch (err) {
      if (err && typeof err === 'object' && 'soft' in err) {
        setStep({ kind: 'error', soft: true, message: String((err as { soft: string }).soft) });
        return;
      }
      if (err && typeof err === 'object' && 'notEnrolled' in err) {
        setStep({ kind: 'not-enrolled' });
        return;
      }
      if (err && typeof err === 'object' && 'onOtherPhone' in err) {
        setRecapture({ busy: false, msg: null });
        setStep({ kind: 'on-other-phone' });
        return;
      }
      setStep({ kind: 'error', message: err instanceof Error ? err.message : 'Something went wrong.' });
    }
  }

  if (step.kind === 'done') {
    return <AttendanceSuccess alreadyMarked={step.alreadyMarked} offline={step.offline} onDone={onBack} />;
  }

  // The native camera Activity takes a beat to launch — until it does, this
  // route's own header would otherwise flash on screen for that gap. Render
  // nothing but the matching background for idle/checking-face so there's
  // nothing visible to flash.
  if (step.kind === 'idle' || step.kind === 'checking-face') {
    return <div className="min-h-full bg-surface-bg" />;
  }

  // Face check already passed here — GPS and the final submit are automatic
  // background steps, not decisions for the user, so they get the same
  // full-screen, header-free treatment as the success screen. The Android
  // location-permission system dialog sits on top of this for a moment the
  // first time; the radar animation keeps something reassuring visible
  // underneath rather than a bare "Getting your location…" line.
  if (step.kind === 'locating') {
    return (
      <div className="animate-enter flex min-h-full flex-col items-center justify-center px-6 text-center">
        <div className="relative flex h-24 w-24 items-center justify-center">
          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-brand-500/30" />
          <span className="absolute inline-flex h-16 w-16 animate-ping rounded-full bg-brand-500/25 [animation-delay:300ms]" />
          <div className="relative flex h-14 w-14 items-center justify-center rounded-full bg-brand shadow-glow">
            <MapPin size={24} className="text-white" />
          </div>
        </div>
        <p className="mt-6 text-base font-semibold text-slate-100">Getting your location…</p>
        <p className="mt-1 text-sm text-slate-400">Confirming you&rsquo;re at the right place</p>
      </div>
    );
  }

  if (step.kind === 'submitting') {
    return (
      <div className="animate-enter flex min-h-full flex-col items-center justify-center px-6 text-center">
        <Loader2 size={36} className="animate-spin text-brand-400" />
        <p className="mt-5 text-base font-semibold text-slate-100">Submitting attendance…</p>
      </div>
    );
  }

  return (
    <div className="animate-enter flex min-h-full flex-col px-6 py-8">
      <button onClick={onBack} className="mb-6 self-start text-sm font-semibold text-brand-300">
        ← Back
      </button>

      <h1 className="mb-1 text-xl font-semibold text-slate-100">Mark Attendance</h1>
      <p className="mb-8 text-sm text-slate-300 capitalize">{workType}</p>

      {step.kind === 'not-enrolled' && (
        <div className="glass !border-danger p-4">
          <p className="text-slate-100">Face ID isn&rsquo;t set up on this account yet.</p>
          <button onClick={() => navigate('/profile/face-id')} className="mt-3 text-sm font-semibold text-brand-300">
            Set up Face ID
          </button>
        </div>
      )}

      {step.kind === 'on-other-phone' && (
        <div className="glass !border-amber-400/40 p-4">
          <p className="font-semibold text-slate-100">Face ID was set up on another phone</p>
          <p className="mt-1 text-sm text-slate-300">
            Your face signature is kept only on the phone where you set it up. To use this phone, ask HR to allow a re-capture, then set up Face ID here.
          </p>
          {recapture.msg ? (
            <p className="mt-3 text-sm text-amber-200">{recapture.msg}</p>
          ) : (
            <button disabled={recapture.busy} onClick={() => void requestRecapture()} className="btn-primary mt-4 w-full py-3 text-sm font-semibold text-white disabled:opacity-50">
              {recapture.busy ? 'Sending…' : 'Send re-capture request to HR'}
            </button>
          )}
          <button onClick={() => navigate('/profile/face-id')} className="mt-3 text-sm font-semibold text-brand-300">Open Face ID</button>
        </div>
      )}

      {step.kind === 'error' && (
        <div className={`glass p-4 ${step.soft ? '!border-amber-400/40' : '!border-danger'}`}>
          <p className="text-slate-100">{step.message}</p>
          <button onClick={() => void handleStart()} className={step.soft ? 'btn-primary mt-4 w-full py-3 text-sm font-semibold text-white' : 'mt-3 text-sm font-semibold text-brand-300'}>
            {step.soft ? 'Scan again' : 'Try again'}
          </button>
        </div>
      )}
    </div>
  );
}

// Full-screen celebratory takeover instead of a "Done" tap — checkmark pops
// in, then auto-returns to Home. One less tap on the single most frequent
// action in the app.
function AttendanceSuccess({
  alreadyMarked,
  offline,
  onDone,
}: {
  alreadyMarked: boolean;
  offline: boolean;
  onDone: () => void;
}) {
  const [show, setShow] = useState(false);

  // Vibration + happy chime the moment the punch lands (lib/feedback.ts).
  useEffect(() => {
    celebrate(offline ? 'offline' : alreadyMarked ? 'already' : 'success');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const raf = requestAnimationFrame(() => setShow(true));
    // Give the offline case a beat longer — there's an extra line of text to
    // read ("will sync automatically") that the normal success screen doesn't have.
    const timer = setTimeout(onDone, offline ? 2400 : 1600);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onDone]);

  return (
    <div className="animate-enter flex min-h-full flex-col items-center justify-center px-6 text-center">
      <div
        className={`flex h-24 w-24 items-center justify-center rounded-full ${offline ? 'bg-amber-500/15' : 'bg-success/15'} transition-all duration-500 ease-out ${
          show ? 'scale-100 opacity-100' : 'scale-50 opacity-0'
        }`}
      >
        <div className={`flex h-16 w-16 items-center justify-center rounded-full ${offline ? 'bg-amber-500' : 'bg-success'}`}>
          <Check size={32} className="text-white" strokeWidth={3} />
        </div>
      </div>
      <p className="mt-5 text-lg font-bold text-slate-100">
        {offline ? 'Saved — Offline' : alreadyMarked ? 'Already Checked In' : 'Attendance Marked!'}
      </p>
      <p className="mt-1 text-sm text-slate-400">{formatDateTime(new Date())}</p>
      {offline && (
        <p className="mt-3 max-w-[240px] text-xs text-amber-300">
          Couldn&rsquo;t reach EDGE right now — this will sync automatically once you&rsquo;re back in range.
        </p>
      )}
    </div>
  );
}
