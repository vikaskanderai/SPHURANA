import { useState } from "react";
import { CheckCircle2, Unlink, Link2, Loader2, AlertCircle, Eye, EyeOff } from "lucide-react";
import { btnCls, btnPrimaryCls } from "../lib/ui";
import { api } from "../lib/api";

const smallInputCls = "w-full bg-slate-900 border border-slate-700 text-slate-100 px-2 py-1.5 rounded text-sm outline-none focus:border-teal-500";

export function ConnCard({ label, conn, onConnect, onDisconnect }) {
  const [form, setForm] = useState({ host: "", port: "5432", database: "", user: "", password: "", ssl: "prefer" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [showPwd, setShowPwd] = useState(false);
  const set = (k) => (e) => setForm(f => ({ ...f, [k]: e.target.value }));

  const connect = async () => {
    if (!form.host || !form.database) return;
    setBusy(true);
    setError("");
    try {
      // /db/test just validates credentials against pg — it never persists
      // anything server-side. The credentials themselves stay in this card's
      // own state and get sent along with each diff request; there's no
      // session-scoped connection to reuse here since source/target can be
      // two entirely unrelated servers.
      await api.post("/db/test", form);
      onConnect({ ...form, name: `${form.host}/${form.database}` });
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  if (conn) {
    return (
      <div className="flex-1 bg-slate-800 border border-slate-700 rounded-md p-3.5">
        <div className="flex items-center justify-between mb-2.5">
          <span className="text-xs uppercase tracking-wide text-slate-500 font-medium">{label}</span>
          <span className="flex items-center gap-1.5 text-emerald-400 text-sm"><CheckCircle2 size={14} />connected</span>
        </div>
        <div className="font-mono text-sm text-slate-100">{conn.host}:{conn.port} / {conn.database}</div>
        <div className="text-slate-500 text-sm">as {conn.user || "postgres"}</div>
        <button className={`${btnCls} mt-2.5`} onClick={onDisconnect}><Unlink size={13} />Change server</button>
      </div>
    );
  }
  return (
    <div className="flex-1 bg-slate-800 border border-slate-700 rounded-md p-3.5">
      <div className="text-xs uppercase tracking-wide text-slate-500 font-medium mb-2.5">{label}</div>
      <div className="mb-2">
        <label className="text-xs text-slate-500 block mb-1">Host</label>
        <input className={smallInputCls} placeholder="10.20.1.11" value={form.host} onChange={set("host")} />
      </div>
      <div className="flex gap-2 mb-2">
        <div className="flex-1"><label className="text-xs text-slate-500 block mb-1">Port</label><input className={smallInputCls} value={form.port} onChange={set("port")} /></div>
        <div className="flex-[2]"><label className="text-xs text-slate-500 block mb-1">Database</label><input className={smallInputCls} placeholder="billing" value={form.database} onChange={set("database")} /></div>
      </div>
      <div className="flex gap-2 mb-3">
        <div className="flex-1"><label className="text-xs text-slate-500 block mb-1">Username</label><input className={smallInputCls} placeholder="postgres" value={form.user} autoComplete="username" onChange={set("user")} /></div>
        <div className="flex-1">
          <label className="text-xs text-slate-500 block mb-1">Password</label>
          <div className="relative">
            <input type={showPwd ? "text" : "password"} className={`${smallInputCls} pr-8`} value={form.password} autoComplete="current-password" onChange={set("password")} />
            <button type="button" className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-300" onClick={() => setShowPwd(s => !s)} tabIndex={-1}>
              {showPwd ? <EyeOff size={13} /> : <Eye size={13} />}
            </button>
          </div>
        </div>
      </div>
      <div className="mb-3">
        <label className="text-xs text-slate-500 block mb-1">SSL mode</label>
        <select className={smallInputCls} value={form.ssl} onChange={set("ssl")}>
          <option value="disable">Disable — no encryption</option>
          <option value="prefer">Prefer — encrypt if the server supports it</option>
          <option value="require">Require — encrypted, certificate not verified</option>
          <option value="verify-full">Verify full — encrypted, certificate &amp; hostname verified</option>
        </select>
      </div>
      {error && <div className="flex items-start gap-1.5 text-rose-400 text-xs mb-3"><AlertCircle size={13} className="flex-shrink-0 mt-0.5" />{error}</div>}
      <button className={`${btnPrimaryCls} w-full justify-center`} onClick={connect} disabled={busy}>
        {busy ? <Loader2 size={13} className="animate-spin" /> : <Link2 size={13} />}
        {busy ? "Connecting…" : "Connect"}
      </button>
    </div>
  );
}
