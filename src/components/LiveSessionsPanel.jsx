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
  const [confirmTarget, setConfirmTarget] = useState(null); // { pid, backendStart } | null
  const timerRef = useRef(null);
  const confirmTimerRef = useRef(null);

  useEffect(() => () => clearTimeout(confirmTimerRef.current), []);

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

  const kill = async (pid, backendStart) => {
    setKillingPid(pid);
    try {
      await api.post(`/activity/${pid}/terminate`, { backendStart });
      const data = await api.get("/activity");
      setRows(data);
    } catch (e) {
      setError(e.message);
    } finally {
      setKillingPid(null);
    }
  };

  // Terminating a session is real and irreversible (it can drop someone
  // else's in-flight transaction), and this table auto-refreshes every 2s,
  // so a single stray click is plausible. First click arms a 3s confirm
  // window; a second click within it actually kills the session.
  //
  // Postgres reuses pids — the session at this pid a moment ago (when the
  // window armed) might not be the session at this pid now. backendStart
  // (Postgres's own per-session identifier) is captured at arm-time and
  // frozen, not re-read from the row at confirm-time, and sent to the
  // server for verification: if a different session has since taken the
  // same pid, the server refuses rather than killing the wrong one.
  const requestKill = (row) => {
    clearTimeout(confirmTimerRef.current);
    if (confirmTarget && confirmTarget.pid === row.pid && confirmTarget.backendStart === row.backendStart) {
      const { pid, backendStart } = confirmTarget;
      setConfirmTarget(null);
      kill(pid, backendStart);
      return;
    }
    setConfirmTarget({ pid: row.pid, backendStart: row.backendStart });
    confirmTimerRef.current = setTimeout(() => setConfirmTarget(null), 3000);
  };

  const dbScoped = db && db !== "all" ? rows.filter(r => r.db === db) : rows;
  const ql = q.toLowerCase();
  const filtered = dbScoped.filter(r => r.user.toLowerCase().includes(ql) || r.db.toLowerCase().includes(ql) || r.query.toLowerCase().includes(ql));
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
                {confirmTarget && confirmTarget.pid === r.pid && confirmTarget.backendStart === r.backendStart ? (
                  <button
                    className="flex items-center gap-1 text-rose-400 text-xs font-medium bg-rose-500/10 border border-rose-500 rounded px-2 py-1 disabled:opacity-40 whitespace-nowrap"
                    disabled={!monitoring || killingPid === r.pid}
                    onClick={() => requestKill(r)}
                    title="Click again to terminate this session"
                  >
                    {killingPid === r.pid ? <Loader2 size={13} className="animate-spin" /> : <XCircle size={13} />}
                    Confirm kill?
                  </button>
                ) : (
                  <button className="text-slate-500 hover:text-rose-400 disabled:opacity-40" disabled={!monitoring} onClick={() => requestKill(r)} title="Terminate this session">
                    <XCircle size={16} />
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}
