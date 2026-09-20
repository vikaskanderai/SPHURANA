import { useEffect } from "react";
import { X } from "lucide-react";
import { AccessControlModule } from "./AccessControlModule";

/**
 * Access Control as an overlay rather than a sidebar screen, because it's the
 * one piece of configuration that has nothing to do with Postgres — it
 * governs the app's own screens. As a sidebar tab it sat behind the connect
 * step, so granting a colleague access meant first connecting to some
 * database you didn't otherwise need. Opened from the account menu, it works
 * the same before and after connecting.
 */
export function AccessControlDialog({ open, onClose }) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-950/80 flex items-start justify-center p-6 overflow-auto"
      onClick={onClose}
    >
      <div
        className="w-full max-w-2xl bg-slate-900 border border-slate-700 rounded-lg shadow-xl mt-10"
        // The backdrop closes on click; clicks inside the panel must not
        // bubble up to it, or interacting with the form would dismiss it.
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between px-5 py-3.5 border-b border-slate-700">
          <div>
            <div className="text-base font-semibold text-slate-100">Access Control</div>
            <div className="text-slate-500 text-xs mt-0.5">Choose which screens Sphurana_app can see</div>
          </div>
          <button className="text-slate-500 hover:text-slate-100 p-1 -mr-1" onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </div>
        <div className="p-5">
          <AccessControlModule />
        </div>
      </div>
    </div>
  );
}
