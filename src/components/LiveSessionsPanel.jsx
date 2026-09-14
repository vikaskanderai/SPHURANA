import { useEffect, useRef, useState } from "react";
import { Search, PlayCircle, StopCircle, XCircle, Loader2 } from "lucide-react";
import { Badge } from "./Badge";
import { api } from "../lib/api";

const POLL_MS = 2000;

export function LiveSessionsPanel({ db }) {
  const [q, setQ] = useState("");
  const [monitoring, setMonitoring] = useState(true);
  const [rows, setRows] = useState([]);
  const [error, setError] = useState("");
  const [killingPid, setKillingPid] = useState(null);
  const timerRef = useRef(null);

  useEffect(() => {
    let cancelled = false;

    const poll = async () => {
      try {
        const data = await api.get("/activity");
        if (!cancelled) { setRows(data); setError(""); }
      } catch (e) {
        if (!cancelled) setError(e.message);
      }
    };

    if (monitoring) {
      poll();
      timerRef.current = setInterval(poll, POLL_MS);
    }
    return () => { cancelled = true; clearInterval(timerRef.current); };
  }, [monitoring]);

  const kill = async (pid) => {
    setKillingPid(pid);
    try {
      await api.post(`/activity/${pid}/terminate`);
      const data = await api.get("/activity");
      setRows(data);
    } catch (e) {
      setError(e.message);
    } finally {
      setKillingPid(null);
    }
  };

  const dbScoped = db && db !== "all" ? rows.filter(r => r.db === db) : rows;
  const filtered = dbScoped.filter(r => r.user.includes(q) || r.db.includes(q) || r.query.toLowerCase().includes(q.toLowerCase()));
  const counts = {
    active: dbScoped.filter(r => r.state === "active").length,
    waiting: dbScoped.filter(r => r.state === "waiting").length,
    idletx: dbScoped.filter(r => r.state === "idletx").length,
    idle: dbScoped.filter(r => r.state === "idle").length,
  };
  const chip = (label, val, color) => (
    <div className="bg-slate-800 border border-slate-700 rounded-md px-3.5 py-2 min-w-[88px]">
      <div className={`text-xl font-semibold font-mono ${color}`}>{val}</div>
      <div className="text-xs text-slate-500 uppercase tracking-wide">{label}</div>
    </div>
  );
  return (
    <>
      <div className="flex gap-2.5 mb-4">
        {chip("Active", counts.active, "text-emerald-400")}
        {chip("Waiting", counts.waiting, "text-rose-400")}
        {chip("Idle in txn", counts.idletx, "text-amber-400")}
        {chip("Idle", counts.idle, "text-slate-500")}
      </div>
      <div className="flex items-center gap-2.5 mb-3">
        <div className="flex items-center gap-2 bg-slate-800 border border-slate-700 focus-within:border-teal-500 rounded-md px-2.5 py-1.5 w-72">
          <Search size={14} className="text-slate-500" />
          <input className="bg-transparent outline-none text-sm text-slate-100 w-full placeholder-slate-600" placeholder="Filter by user, database, or query text" value={q} onChange={e => setQ(e.target.value)} />
        </div>
        <button className={`ml-auto flex items-center gap-1.5 px-3.5 py-1.5 rounded-md text-sm font-medium border ${monitoring ? "bg-rose-500/10 border-rose-500 text-rose-400" : "bg-emerald-500/10 border-emerald-500 text-emerald-400"}`} onClick={() => setMonitoring(m => !m)}>
          {monitoring ? <StopCircle size={15} /> : <PlayCircle size={15} />}
          {monitoring ? "Stop monitoring" : "Start monitoring"}
        </button>
      </div>
      {!monitoring && <div className="text-slate-500 text-sm italic mb-2.5">Monitoring stopped — no new samples are being captured or logged. Showing last snapshot.</div>}
      {error && <div className="text-rose-400 text-sm mb-2.5">{error}</div>}
      <table className={`w-full border-collapse ${monitoring ? "" : "opacity-40"}`}>
        <thead>
          <tr>
            {["PID", "User", "Database", "State", "Wait event", "Query", "Duration", ""].map(h => (
              <th key={h} className="text-left text-xs uppercase tracking-wide text-slate-500 font-medium px-2.5 py-1.5 border-b border-slate-700">{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {filtered.map(r => (
            <tr key={r.pid} className="hover:bg-slate-800/60">
              <td className="font-mono text-slate-500 px-2.5 py-2 border-b border-slate-800 text-sm">{r.pid}</td>
              <td className="px-2.5 py-2 border-b border-slate-800 text-sm">{r.user}</td>
              <td className="px-2.5 py-2 border-b border-slate-800 text-sm">{r.db}</td>
              <td className="px-2.5 py-2 border-b border-slate-800"><Badge state={r.state} /></td>
              <td className="font-mono text-slate-400 px-2.5 py-2 border-b border-slate-800 text-sm">{r.wait}</td>
              <td className="font-mono text-slate-400 px-2.5 py-2 border-b border-slate-800 text-sm max-w-[280px] truncate" title={r.query}>{r.query}</td>
              <td className="font-mono px-2.5 py-2 border-b border-slate-800 text-sm">{r.dur}</td>
              <td className="px-2.5 py-2 border-b border-slate-800">
                <button className="text-slate-500 hover:text-rose-400 disabled:opacity-40" disabled={!monitoring || killingPid === r.pid} onClick={() => kill(r.pid)}>
                  {killingPid === r.pid ? <Loader2 size={16} className="animate-spin" /> : <XCircle size={16} />}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}
