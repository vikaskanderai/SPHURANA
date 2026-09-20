import { useEffect, useState } from "react";
import { Activity, FileCode2, GitCompare, Loader2 } from "lucide-react";
import { LoginScreen } from "./components/LoginScreen";
import { ConnectScreen } from "./components/ConnectScreen";
import { ActivityModule } from "./components/ActivityModule";
import { ScriptGenModule } from "./components/ScriptGenModule";
import { SchemaDiffModule } from "./components/SchemaDiffModule";
import { AccessControlDialog } from "./components/AccessControlDialog";
import { UserMenu } from "./components/UserMenu";
import { Brand } from "./components/Brand";
import { api } from "./lib/api";

// Sidebar entries, each tied to the screen permission that governs it. These
// are the screens that operate on a connected database; Access Control isn't
// among them — it configures the app itself, so it lives in the account menu
// and is reachable without connecting to anything.
const NAV = [
  { id: "activity", label: "Activity Monitor", icon: Activity, screen: "activity", title: "Activity Monitor", desc: "Live sessions, wait events, and query state" },
  { id: "scriptgen", label: "Script Generator", icon: FileCode2, screen: "scriptgen", title: "Script Generator", desc: "Select objects and generate DDL" },
  { id: "diff", label: "Schema Diff", icon: GitCompare, screen: "diff", title: "Schema Diff", desc: "Compare two independently connected databases" },
];

function tabFromUrl() {
  return new URLSearchParams(window.location.search).get("tab");
}

/**
 * The tabs this identity may actually open. Activity Monitor is shown if
 * EITHER of its two sub-tabs is granted — the module itself decides which of
 * them to render, so granting only Query Log still needs the nav entry.
 */
function visibleNav(identity) {
  if (!identity) return [];
  const has = (id) => identity.screens?.includes(id);
  return NAV.filter(n => {
    if (n.id === "activity") return has("activity") || has("querylog");
    return has(n.screen);
  });
}

export default function App() {
  const [checkingSession, setCheckingSession] = useState(true);
  const [stage, setStage] = useState("login");
  const [dbMeta, setDbMeta] = useState(null);
  const [identity, setIdentity] = useState(null);
  const [accessOpen, setAccessOpen] = useState(false);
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
        setIdentity(me);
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
    setIdentity(null);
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
        <LoginScreen onSuccess={(me) => { setIdentity(me); setStage("connect"); }} />
      </div>
    );
  }
  if (stage === "connect") {
    return (
      <div className="h-screen bg-slate-950 font-sans text-base relative">
        <div className="absolute top-3.5 right-5 z-10">
          <UserMenu identity={identity} onSignOut={signOut} onOpenAccess={() => setAccessOpen(true)} />
        </div>
        <ConnectScreen onConnected={(meta) => { setDbMeta(meta); setStage("app"); }} />
        <AccessControlDialog open={accessOpen} onClose={() => setAccessOpen(false)} />
      </div>
    );
  }

  const nav = visibleNav(identity);
  // A tab from the URL is only honored if this identity may actually open it
  // — otherwise a bookmarked or hand-typed ?tab=diff would render a screen
  // the account isn't granted. (Its API calls would be refused regardless;
  // this just avoids showing a broken shell around them.)
  const current = nav.find(n => n.id === tab) ?? nav[0];

  if (!current) {
    return (
      <div className="h-screen bg-slate-950 text-slate-100 font-sans flex flex-col items-center justify-center gap-3 px-6 text-center relative">
        <div className="absolute top-3.5 right-5 z-10">
          <UserMenu identity={identity} onSignOut={signOut} onOpenAccess={() => setAccessOpen(true)} />
        </div>
        <Brand />
        <div className="text-slate-300 -mt-2">No screens have been enabled for this account.</div>
        <div className="text-slate-500 text-sm max-w-md">
          Ask a developer to sign in as <span className="font-mono text-slate-400">Sphurana_dev</span> and grant
          access under Access Control. To use a different account, sign out from the menu above.
        </div>
        <AccessControlDialog open={accessOpen} onClose={() => setAccessOpen(false)} />
      </div>
    );
  }

  return (
    <div className="flex h-screen bg-slate-950 text-slate-100 font-sans text-base">
      <div className="w-56 bg-slate-900 border-r border-slate-700 flex flex-col flex-shrink-0">
        <div className="px-4 pt-4 pb-3 border-b border-slate-700">
          <div className="font-semibold text-sm tracking-wide">SPHURANA</div>
          <div className="text-slate-500 text-xs mt-0.5">Postgres operations console</div>
        </div>
        <div className="p-2.5 flex flex-col gap-0.5">
          {nav.map(n => (
            <button key={n.id} className={`flex items-center gap-2.5 px-2.5 py-2 rounded-md text-sm text-left ${current.id === n.id ? "bg-teal-500/10 text-teal-400" : "text-slate-400 hover:bg-slate-800 hover:text-slate-100"}`} onClick={() => selectTab(n.id)}>
              <n.icon size={16} />{n.label}
            </button>
          ))}
        </div>
        {/* Identity and sign out live in the header's account menu, the same
            place they sit on every other screen — not duplicated here. */}
        <div className="mt-auto px-4 py-3 border-t border-slate-700">
          <span className="text-slate-600 text-xs">v0.4 — pre-release</span>
        </div>
      </div>
      <div className="flex-1 flex flex-col min-w-0">
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-slate-700 flex-shrink-0">
          <div>
            <div className="text-base font-semibold">{current.title}</div>
            <div className="text-slate-500 text-xs mt-0.5">{current.desc}</div>
          </div>
          <div className="flex items-center gap-2.5">
            {current.id === "activity" && <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />}
            {dbMeta && (
              <span className="font-mono text-slate-400 text-sm bg-slate-800 border border-slate-700 px-2.5 py-1.5 rounded-md">
                {dbMeta.database} <span className="text-slate-600">@</span> {dbMeta.host}:{dbMeta.port}
              </span>
            )}
            <UserMenu identity={identity} onSignOut={signOut} onOpenAccess={() => setAccessOpen(true)} />
          </div>
        </div>
        <div className={`flex-1 overflow-auto ${current.id === "scriptgen" ? "" : "p-5"}`}>
          {current.id === "activity" && <ActivityModule screens={identity?.screens ?? []} />}
          {current.id === "scriptgen" && <ScriptGenModule />}
          {current.id === "diff" && <SchemaDiffModule />}
        </div>
      </div>
      <AccessControlDialog open={accessOpen} onClose={() => setAccessOpen(false)} />
    </div>
  );
}
