import { useEffect, useState } from "react";
import { LiveSessionsPanel } from "./LiveSessionsPanel";
import { QueryLogPanel } from "./QueryLogPanel";
import { api } from "../lib/api";

export function ActivityModule() {
  const [tab, setTab] = useState("live");
  const [databases, setDatabases] = useState([]);
  const [selectedDb, setSelectedDb] = useState("all");

  useEffect(() => {
    api.get("/db/databases").then(res => setDatabases(res.databases)).catch(() => {});
  }, []);

  return (
    <>
      <div className="flex items-center gap-3 mb-4">
        <div className="flex gap-1 bg-slate-800 border border-slate-700 rounded-md p-1 w-fit">
          <button className={`px-3.5 py-1.5 rounded text-sm ${tab === "live" ? "bg-teal-500/10 text-teal-400" : "text-slate-400"}`} onClick={() => setTab("live")}>
            Live sessions
          </button>
          <button className={`px-3.5 py-1.5 rounded text-sm ${tab === "log" ? "bg-teal-500/10 text-teal-400" : "text-slate-400"}`} onClick={() => setTab("log")}>
            Query log
          </button>
        </div>
        <select className="bg-slate-800 border border-slate-700 text-slate-100 px-2.5 py-1.5 rounded-md text-sm ml-auto outline-none focus:border-teal-500" value={selectedDb} onChange={e => setSelectedDb(e.target.value)}>
          <option value="all">All databases</option>
          {databases.map(db => <option key={db} value={db}>{db}</option>)}
        </select>
      </div>
      {tab === "live" ? <LiveSessionsPanel db={selectedDb} /> : <QueryLogPanel db={selectedDb} />}
    </>
  );
}
