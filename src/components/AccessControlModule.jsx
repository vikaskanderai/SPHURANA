import { useEffect, useState } from "react";
import { Loader2, Check } from "lucide-react";
import { api } from "../lib/api";
import { btnPrimaryCls } from "../lib/ui";

/**
 * Developer-only. Chooses which screens the Sphurana_app account can see.
 * The screen catalog comes from the server rather than being hardcoded here,
 * so this form always matches the screens the server actually gates on.
 */
export function AccessControlModule() {
  const [screens, setScreens] = useState([]);
  const [selected, setSelected] = useState([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    api.get("/access")
      .then(res => {
        setScreens(res.screens);
        setSelected(res.appScreens);
      })
      .catch(e => setError(e.message))
      .finally(() => setLoading(false));
  }, []);

  const toggle = (id) => {
    setSaved(false);
    setSelected(prev => (prev.includes(id) ? prev.filter(s => s !== id) : [...prev, id]));
  };

  const save = async () => {
    setSaving(true); setError(""); setSaved(false);
    try {
      // The server echoes what it actually stored, which is what we adopt —
      // it drops ids it doesn't recognize rather than failing the request.
      const res = await api.put("/access", { appScreens: selected });
      setSelected(res.appScreens);
      setSaved(true);
    } catch (e) {
      setError(e.message);
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return <div className="text-slate-500 text-sm flex items-center gap-2"><Loader2 size={14} className="animate-spin" />Loading access configuration…</div>;
  }

  return (
    <div>
      {error && <div className="text-rose-400 text-sm mb-3">{error}</div>}

      <div className="border border-slate-700 rounded-md divide-y divide-slate-800 mb-4">
        {screens.map(s => {
          const on = selected.includes(s.id);
          return (
            <label key={s.id} className="flex items-start gap-3 px-3.5 py-3 cursor-pointer hover:bg-slate-800/60">
              <input
                type="checkbox"
                className="mt-1 accent-teal-500 w-4 h-4 flex-shrink-0"
                checked={on}
                onChange={() => toggle(s.id)}
              />
              <div>
                <div className={`text-sm ${on ? "text-slate-100" : "text-slate-400"}`}>{s.label}</div>
                <div className="text-slate-500 text-xs mt-0.5">{s.description}</div>
              </div>
            </label>
          );
        })}
      </div>

      <div className="flex items-center gap-3">
        <button className={btnPrimaryCls} onClick={save} disabled={saving}>
          {saving ? <Loader2 size={14} className="animate-spin" /> : <Check size={14} />}
          {saving ? "Saving…" : "Save access"}
        </button>
        {saved && <span className="text-emerald-400 text-sm">Saved — takes effect on their next page load.</span>}
        {selected.length === 0 && !saved && (
          <span className="text-amber-400/90 text-sm">Nothing selected — Sphurana_app will see no screens at all.</span>
        )}
      </div>
    </div>
  );
}
