import { useEffect, useState } from "react";
import { Activity, FileCode2, GitCompare, LogOut, Loader2 } from "lucide-react";
import { LoginScreen } from "./components/LoginScreen";
import { ConnectScreen } from "./components/ConnectScreen";
import { ActivityModule } from "./components/ActivityModule";
import { ScriptGenModule } from "./components/ScriptGenModule";
import { SchemaDiffModule } from "./components/SchemaDiffModule";
import { Brand } from "./components/Brand";
import { api } from "./lib/api";

const VALID_TABS = new Set(["activity", "scriptgen", "diff"]);

function tabFromUrl() {
  const t = new URLSearchParams(window.location.search).get("tab");
  return VALID_TABS.has(t) ? t : "activity";
}

export default function App() {
  const [checkingSession, setCheckingSession] = useState(true);
  const [stage, setStage] = useState("login");
  const [dbMeta, setDbMeta] = useState(null);
  // Which tab is open is a UI preference, not server state — but it should
  // still survive a refresh, same as the session/connection do. The URL is
  // the natural place for that (also makes a tab linkable/bookmarkable).
  const [tab, setTab] = useState(tabFromUrl);

  const selectTab = (id) => {
    setTab(id);
    const url = new URL(window.location.href);
    url.searchParams.set("tab", id);
    window.history.replaceState({}, "", url);
  };

  // The backend session and DB connection are real server-side state, not
  // something this component owns — a page refresh wipes React state but
  // leaves both intact, so re-sync on mount instead of assuming "login".
  useEffect(() => {
    (async () => {
      try {
        const me = await api.get("/auth/me");
        if (!me.authenticated) return;
        const status = await api.get("/db/status");
        if (status.primary) {
          setDbMeta(status.primary);
          setStage("app");
        } else {
          setStage("connect");
        }
      } catch {
        // Treat any failure as "not signed in" — the login screen is the safe default.
      } finally {
        setCheckingSession(false);
      }
    })();
  }, []);

  const signOut = async () => {
    await api.post("/auth/logout").catch(() => {});
    setDbMeta(null);
    setStage("login");
  };

  if (checkingSession) {
    return (
      <div className="h-screen bg-slate-950 flex flex-col items-center justify-center">
        <Brand />
        <Loader2 size={20} className="text-teal-400 animate-spin -mt-4" />
      </div>
    );
  }

  if (stage === "login") {
    return (
      <div className="h-screen bg-slate-950 font-sans text-base">
        <LoginScreen onSuccess={() => setStage("connect")} />
      </div>
    );
  }
  if (stage === "connect") {
    return (
      <div className="h-screen bg-slate-950 font-sans text-base">
        <ConnectScreen onConnected={(meta) => { setDbMeta(meta); setStage("app"); }} />
      </div>
    );
  }

  const nav = [
    { id: "activity", label: "Activity Monitor", icon: Activity },
    { id: "scriptgen", label: "Script Generator", icon: FileCode2 },
    { id: "diff", label: "Schema Diff", icon: GitCompare },
  ];
  const headers = {
    activity: { title: "Activity Monitor", desc: "Live sessions, wait events, and query state" },
    scriptgen: { title: "Script Generator", desc: "Select objects and generate DDL" },
    diff: { title: "Schema Diff", desc: "Compare two independently connected databases" },
  };

  return (
    <div className="flex h-screen bg-slate-950 text-slate-100 font-sans text-base">
      <div className="w-56 bg-slate-900 border-r border-slate-700 flex flex-col flex-shrink-0">
        <div className="px-4 pt-4 pb-3 border-b border-slate-700">
          <div className="font-semibold text-sm tracking-wide">SPHURANA</div>
          <div className="text-slate-500 text-xs mt-0.5">Postgres operations console</div>
        </div>
        <div className="p-2.5 flex flex-col gap-0.5">
          {nav.map(n => (
            <button key={n.id} className={`flex items-center gap-2.5 px-2.5 py-2 rounded-md text-sm text-left ${tab === n.id ? "bg-teal-500/10 text-teal-400" : "text-slate-400 hover:bg-slate-800 hover:text-slate-100"}`} onClick={() => selectTab(n.id)}>
              <n.icon size={16} />{n.label}
            </button>
          ))}
        </div>
        <div className="mt-auto px-4 py-3 border-t border-slate-700 flex items-center justify-between">
          <span className="text-slate-600 text-xs">v0.4 — pre-release</span>
          <button className="text-slate-500 hover:text-rose-400 flex items-center gap-1 text-xs" onClick={signOut}>
            <LogOut size={13} />Sign out
          </button>
        </div>
      </div>
      <div className="flex-1 flex flex-col min-w-0">
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-slate-700 flex-shrink-0">
          <div>
            <div className="text-base font-semibold">{headers[tab].title}</div>
            <div className="text-slate-500 text-xs mt-0.5">{headers[tab].desc}</div>
          </div>
          <div className="flex items-center gap-2.5">
            {tab === "activity" && <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />}
            {dbMeta && (
              <span className="font-mono text-slate-400 text-sm bg-slate-800 border border-slate-700 px-2.5 py-1.5 rounded-md">
                {dbMeta.database} <span className="text-slate-600">@</span> {dbMeta.host}:{dbMeta.port}
              </span>
            )}
          </div>
        </div>
        <div className={`flex-1 overflow-auto ${tab === "scriptgen" ? "" : "p-5"}`}>
          {tab === "activity" && <ActivityModule />}
          {tab === "scriptgen" && <ScriptGenModule />}
          {tab === "diff" && <SchemaDiffModule />}
        </div>
      </div>
    </div>
  );
}
