import { useState } from "react";
import { CircleUserRound, LogOut, ShieldCheck } from "lucide-react";

/**
 * The account affordance, used on every signed-in screen so it sits in the
 * same place everywhere. Collapsed to an icon; the username, role and sign
 * out appear on hover.
 *
 * Opens on hover *and* on click: hover alone would leave the only way to
 * sign out unreachable on a touch screen, and this is a LAN tool that gets
 * opened from tablets.
 */
export function UserMenu({ identity, onSignOut, onOpenAccess }) {
  const [open, setOpen] = useState(false);

  if (!identity?.user) return null;

  return (
    <div
      className="relative"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <button
        className={`flex items-center rounded-full p-1 ${open ? "text-teal-400" : "text-slate-400 hover:text-slate-100"}`}
        onClick={() => setOpen(o => !o)}
        aria-label={`Signed in as ${identity.user}`}
        aria-expanded={open}
      >
        <CircleUserRound size={22} />
      </button>

      {open && (
        // top-full with padding rather than a margin: a margin would leave a
        // dead gap between the icon and the panel that closes the menu as the
        // pointer crosses it.
        <div className="absolute right-0 top-full pt-2 z-20">
          <div className="w-52 bg-slate-900 border border-slate-700 rounded-md shadow-xl overflow-hidden">
            <div className="px-3.5 py-2.5 border-b border-slate-800">
              <div className="font-mono text-sm text-slate-200 truncate">{identity.user}</div>
              <div className="text-slate-500 text-xs mt-0.5">
                {identity.isDeveloper ? "Developer" : "Application Engineer"}
              </div>
            </div>
            {/* Developer-only, and deliberately here rather than in the
                sidebar: it configures the app's own screens, not anything in
                Postgres, so it shouldn't require connecting to a database
                first. */}
            {identity.isDeveloper && onOpenAccess && (
              <button
                className="w-full flex items-center gap-2 px-3.5 py-2.5 text-sm text-slate-400 hover:bg-slate-800 hover:text-slate-100 text-left border-b border-slate-800"
                onClick={() => { setOpen(false); onOpenAccess(); }}
              >
                <ShieldCheck size={14} />Access Control
              </button>
            )}
            <button
              className="w-full flex items-center gap-2 px-3.5 py-2.5 text-sm text-slate-400 hover:bg-slate-800 hover:text-rose-400 text-left"
              onClick={onSignOut}
            >
              <LogOut size={14} />Sign out
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
