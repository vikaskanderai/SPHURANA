import { useEffect, useRef, useState } from "react";
import { PlayCircle, StopCircle, Search, Copy, Trash2, AlertTriangle, Loader2, X } from "lucide-react";
import { api } from "../lib/api";
import { btnCls, btnPrimaryCls } from "../lib/ui";

const POLL_MS = 1000;
const STATUS_POLL_MS = 3000;
const MAX_ENTRIES = 1000;

export function QueryLogPanel({ db }) {
  const [status, setStatus] = useState("idle"); // idle | starting | pending_restart | active | stopping
  const [entries, setEntries] = useState([]);
  const [q, setQ] = useState("");
  const [error, setError] = useState("");
  const [copiedKey, setCopiedKey] = useState(null);
  // Surfaced once the moment the cap is actually hit (not just "you're at
  // 1000" — the static counter below already says that) — otherwise a user
  // investigating "what ran 20 minutes ago" during a busy stream could lose
  // data without any active signal that it happened.
  const [capNotice, setCapNotice] = useState(false);
  const timerRef = useRef(null);
  const keyRef = useRef(0);
  const entriesCountRef = useRef(0);
  const capHitRef = useRef(false);
  const statusRef = useRef(status);
  statusRef.current = status;

  const addEntries = (fresh) => {
    if (!capHitRef.current && entriesCountRef.current + fresh.length > MAX_ENTRIES) {
      capHitRef.current = true;
      setCapNotice(true);
    }
    setEntries(prev => {
      const withKeys = fresh.map(e => ({ ...e, key: keyRef.current++ }));
      const combined = [...withKeys.reverse(), ...prev].slice(0, MAX_ENTRIES);
      entriesCountRef.current = combined.length;
      return combined;
    });
  };

  const clearEntries = () => {
    setEntries([]);
    entriesCountRef.current = 0;
    capHitRef.current = false;
    setCapNotice(false);
  };

  const startPolling = () => {
    clearInterval(timerRef.current);
    timerRef.current = setInterval(async () => {
      try {
        const { entries: fresh } = await api.get("/logstream/poll");
        if (fresh.length) addEntries(fresh);
      } catch (e) {
        setError(e.message);
        clearInterval(timerRef.current);
        setStatus("idle");
      }
    }, POLL_MS);
  };

  const pollForRestart = () => {
    clearInterval(timerRef.current);
    timerRef.current = setInterval(async () => {
      try {
        const res = await api.get("/logstream/status");
        if (res.status === "active") {
          setStatus("active");
          startPolling();
        }
      } catch (e) {
        setError(e.message);
        clearInterval(timerRef.current);
        setStatus("idle");
      }
    }, STATUS_POLL_MS);
  };

  // The server, not this component, owns whether a stream is running — a page
  // refresh resets local state but leaves the stream (and its logging settings)
  // active, so re-sync on mount instead of assuming "idle".
  useEffect(() => {
    api.get("/logstream/status")
      .then(res => {
        if (res.status === "active") { setStatus("active"); startPolling(); }
        else if (res.status === "pending_restart") { setStatus("pending_restart"); pollForRestart(); }
      })
      .catch(() => {});
    return () => clearInterval(timerRef.current);
  }, []);

  // log_min_duration_statement/log_line_prefix are instance-wide Postgres
  // settings, not per-connection — leaving them changed (every query logged,
  // a disk-fill risk on a busy server) until a 10-minute idle watchdog
  // notices is a real exposure window for the ordinary case of just closing
  // the tab. sendBeacon fires reliably during unload (unlike a normal
  // fetch(), which the browser can cancel mid-flight) and needs no response,
  // so a graceful tab close restores settings immediately instead of relying
  // on the watchdog as the only backstop. The watchdog still exists for the
  // ungraceful cases this can't catch (a crash, a killed process, losing
  // network) — this is a faster path for the common case, not a replacement.
  useEffect(() => {
    const stopBeacon = () => {
      if (statusRef.current === "active" || statusRef.current === "pending_restart") {
        navigator.sendBeacon?.("/api/logstream/stop");
      }
    };
    window.addEventListener("pagehide", stopBeacon);
    window.addEventListener("beforeunload", stopBeacon);
    return () => {
      window.removeEventListener("pagehide", stopBeacon);
      window.removeEventListener("beforeunload", stopBeacon);
    };
  }, []);

  const start = async () => {
    setError(""); setStatus("starting");
    try {
      const res = await api.post("/logstream/start");
      if (res.needsRestart) {
        setStatus("pending_restart");
        pollForRestart();
      } else {
        setStatus("active");
        startPolling();
      }
    } catch (e) {
      setError(e.message);
      setStatus("idle");
    }
  };

  const stop = async () => {
    clearInterval(timerRef.current);
    setStatus("stopping");
    try {
      const res = await api.post("/logstream/stop");
      if (res.entries?.length) addEntries(res.entries);
    } catch (e) {
      setError(e.message);
    } finally {
      setStatus("idle");
    }
  };

  const copy = (entry) => {
    navigator.clipboard.writeText(entry.sql).catch(() => {});
    setCopiedKey(entry.key);
    setTimeout(() => setCopiedKey(k => (k === entry.key ? null : k)), 1200);
  };

  const dbScoped = db && db !== "all" ? entries.filter(e => e.db === db) : entries;
  const ql = q.toLowerCase();
  const filtered = dbScoped.filter(e =>
    e.sql.toLowerCase().includes(ql) || e.user.toLowerCase().includes(ql) || e.db.toLowerCase().includes(ql)
  );

  const running = status === "active" || status === "pending_restart" || status === "starting";

  return (
    <>
      <div className="flex items-center gap-2.5 mb-3">
        <div className="flex items-center gap-2 bg-slate-800 border border-slate-700 focus-within:border-teal-500 rounded-md px-2.5 py-1.5 w-72">
          <Search size={14} className="text-slate-500" />
          <input className="bg-transparent outline-none text-sm text-slate-100 w-full placeholder-slate-600" placeholder="Filter by SQL text, user, or database" value={q} onChange={e => setQ(e.target.value)} />
        </div>
        <button className={btnCls} onClick={clearEntries} disabled={entries.length === 0}>
          <Trash2 size={14} />Clear
        </button>
        <button
          className={`ml-auto flex items-center gap-1.5 px-3.5 py-1.5 rounded-md text-sm font-medium border ${running ? "bg-rose-500/10 border-rose-500 text-rose-400" : "bg-emerald-500/10 border-emerald-500 text-emerald-400"}`}
          onClick={running ? stop : start}
          disabled={status === "starting" || status === "stopping"}
        >
          {status === "starting" || status === "stopping" ? <Loader2 size={15} className="animate-spin" /> : running ? <StopCircle size={15} /> : <PlayCircle size={15} />}
          {status === "starting" ? "Starting…" : status === "stopping" ? "Stopping…" : running ? "Stop logging" : "Start logging"}
        </button>
      </div>

      {error && <div className="text-rose-400 text-sm mb-2.5">{error}</div>}

      {status === "pending_restart" && (
        <div className="flex items-start gap-2.5 bg-amber-500/10 border border-amber-500/40 text-amber-300 text-sm rounded-md px-3.5 py-3 mb-3">
          <AlertTriangle size={16} className="flex-shrink-0 mt-0.5" />
          <div>
            <div className="font-medium">Postgres restart required</div>
            <div className="text-amber-300/80 mt-0.5">
              <code className="font-mono">logging_collector</code> was off and can only be turned on by restarting the server —
              Sphurana won't do this for you. Restart Postgres yourself (e.g. <code className="font-mono">sudo systemctl restart postgresql</code>),
              and this will pick up automatically once it's back.
            </div>
          </div>
        </div>
      )}

      {capNotice && (
        <div className="flex items-start gap-2.5 bg-amber-500/10 border border-amber-500/40 text-amber-300 text-sm rounded-md px-3.5 py-3 mb-3">
          <AlertTriangle size={16} className="flex-shrink-0 mt-0.5" />
          <div className="flex-1">
            <div className="font-medium">Older entries are now rolling off</div>
            <div className="text-amber-300/80 mt-0.5">
              You've hit the {MAX_ENTRIES}-entry capture limit — the oldest entries are being dropped as new ones arrive. Copy or export anything you still need before it scrolls away.
            </div>
          </div>
          <button className="text-amber-300/60 hover:text-amber-300 flex-shrink-0" onClick={() => setCapNotice(false)} title="Dismiss">
            <X size={15} />
          </button>
        </div>
      )}

      <div className="text-slate-500 text-xs mb-2">
        {dbScoped.length} entr{dbScoped.length === 1 ? "y" : "ies"} captured (capped at {MAX_ENTRIES})
        {status === "active" && " — logging every statement on this server while active"}
      </div>

      <div className="border border-slate-700 rounded-md overflow-hidden">
        {filtered.length === 0 ? (
          <div className="text-slate-500 text-sm text-center py-10">
            {running ? "Waiting for queries…" : "Start logging to capture query history."}
          </div>
        ) : (
          <div className="max-h-[28rem] overflow-auto divide-y divide-slate-800">
            {filtered.map(e => (
              <div key={e.key} className="px-3.5 py-2.5 hover:bg-slate-800/60 group">
                <div className="flex items-center gap-2.5 text-xs text-slate-500 mb-1">
                  <span className="font-mono">{e.timestamp}</span>
                  <span>·</span>
                  <span>{e.user}@{e.db}</span>
                  <span>·</span>
                  <span className="font-mono">pid {e.pid}</span>
                  {e.durationMs != null && (
                    <>
                      <span>·</span>
                      <span className="text-teal-400 font-mono">{e.durationMs}ms</span>
                    </>
                  )}
                  {e.error && (
                    <>
                      <span>·</span>
                      <span className="flex items-center gap-1 text-rose-400 font-medium">
                        <AlertTriangle size={11} />failed
                      </span>
                    </>
                  )}
                  <button className="ml-auto opacity-0 group-hover:opacity-100 flex items-center gap-1 text-slate-500 hover:text-teal-400" onClick={() => copy(e)}>
                    <Copy size={12} />{copiedKey === e.key ? "Copied" : "Copy"}
                  </button>
                </div>
                <div className={`font-mono text-sm whitespace-pre-wrap break-all ${e.error ? "text-rose-200" : "text-slate-200"}`}>{e.sql}</div>
                {e.error && <div className="font-mono text-xs text-rose-400/90 whitespace-pre-wrap break-all mt-1">{e.error}</div>}
              </div>
            ))}
          </div>
        )}
      </div>
    </>
  );
}
