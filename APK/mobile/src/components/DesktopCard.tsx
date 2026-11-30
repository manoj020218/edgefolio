import { Browser } from '@capacitor/browser';
import { Monitor } from 'lucide-react';

// Shown to app-only companies (cloud mode, not linked to EdgeFolio for Windows).
export default function DesktopCard() {
  return (
    <div className="glass space-y-2 p-4">
      <div className="flex items-center gap-2.5">
        <span className="flex h-8 w-8 items-center justify-center rounded-full bg-brand-500/25 text-brand-300"><Monitor size={15} /></span>
        <p className="text-sm font-bold text-[#f4f5fb]">EdgeFolio for Windows</p>
      </div>
      <p className="text-xs leading-relaxed text-slate-300">
        Need salary, PF, ESI and payslips? <b className="text-slate-100">EdgeFolio for Windows</b> runs full HRMS and payroll on your office PC and connects to this app.
      </p>
      <button type="button" onClick={() => void Browser.open({ url: 'https://edgefolio.iotsoft.in/' })} className="btn-ghost w-full py-2.5 text-sm font-semibold">
        Get EdgeFolio for Windows
      </button>
    </div>
  );
}
