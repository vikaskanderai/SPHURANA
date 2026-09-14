import { Database } from "lucide-react";

export function Brand() {
  return (
    <div className="mb-8 flex flex-col items-center text-center">
      <div className="flex items-center gap-3 mb-2.5">
        <div className="w-10 h-10 rounded-lg bg-teal-500/10 border border-teal-500/40 flex items-center justify-center">
          <Database size={20} className="text-teal-400" />
        </div>
        <div className="text-3xl font-bold text-slate-100 tracking-[0.06em]">SPHURANA</div>
      </div>
      <div className="text-teal-400 text-xs font-medium tracking-[0.25em] uppercase">Postgres operations console</div>
    </div>
  );
}
