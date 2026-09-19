import { useState } from "react";
import {
  Wifi, Radar, Server, ShieldCheck, CheckCircle2, XCircle, Link2, Loader2, Eye, EyeOff, Search,
} from "lucide-react";
import { inputCls, labelCls, btnCls } from "../lib/ui";
import { Brand } from "./Brand";
import { api } from "../lib/api";

function PasswordField({ value, onChange }) {
  const [show, setShow] = useState(false);
  return (
    <div>
      <label className={labelCls}>Password</label>
      <div className="relative">
        <input className={`${inputCls} pr-9`} type={show ? "text" : "password"} value={value} onChange={onChange} autoComplete="current-password" />
        <button type="button" className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-500" onClick={() => setShow(s => !s)}>
          {show ? <EyeOff size={14} /> : <Eye size={14} />}
        </button>
      </div>
    </div>
  );
}

export function ConnectScreen({ onConnected }) {
  const [mode, setMode] = useState("scan");
  const [scanning, setScanning] = useState(false);
  const [scanned, setScanned] = useState(false);
  const [scanError, setScanError] = useState("");
  const [subnet, setSubnet] = useState("");
  const [foundServers, setFoundServers] = useState([]);
  const [filterQuery, setFilterQuery] = useState("");
  const [picked, setPicked] = useState(null);
  const [form, setForm] = useState({ host: "", port: "5432", database: "", user: "", password: "", ssl: "prefer" });
  const [testState, setTestState] = useState("idle");
  const [testError, setTestError] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [connectError, setConnectError] = useState("");

  const scan = async () => {
    setScanning(true); setScanned(false); setScanError(""); setPicked(null); setFilterQuery("");
    try {
      const res = await api.post("/network/scan", {});
      setFoundServers(res.servers);
      setSubnet(res.subnets[0] ?? "");
      setScanned(true);
    } catch (e) {
      setScanError(e.message);
    } finally {
      setScanning(false);
    }
  };
  const pick = (srv) => {
    setPicked(`${srv.host}:${srv.port}`);
    setForm(f => ({ ...f, host: srv.host, port: String(srv.port), database: "", user: "", password: "" }));
    setTestState("idle");
  };
  const set = (k) => (e) => { setForm(f => ({ ...f, [k]: e.target.value })); setTestState("idle"); setConnectError(""); };

  // Scan and manual entry are separate flows — carrying one's host/database/
  // credentials into the other (e.g. a picked scan result's host silently
  // showing up in the manual entry fields) is confusing, not convenient.
  const switchMode = (newMode) => {
    if (newMode === mode) return;
    setMode(newMode);
    setPicked(null);
    setForm({ host: "", port: "5432", database: "", user: "", password: "", ssl: "prefer" });
    setTestState("idle");
    setTestError("");
    setConnectError("");
  };

  const testConnection = async () => {
    setTestState("testing"); setTestError("");
    try {
      await api.post("/db/test", form);
      setTestState("ok");
    } catch (e) {
      setTestError(e.message);
      setTestState("fail");
    }
  };

  const connect = async () => {
    setConnecting(true); setConnectError("");
    try {
      const res = await api.post("/db/connect", { ...form, name: "primary" });
      onConnected(res.meta);
    } catch (e) {
      setConnectError(e.message);
    } finally {
      setConnecting(false);
    }
  };

  const filteredServers = foundServers.filter(s =>
    `${s.host}:${s.port}`.includes(filterQuery) || (s.hostname ?? "").toLowerCase().includes(filterQuery.toLowerCase())
  );

  return (
    <div className="w-full h-full flex items-center justify-center bg-slate-950 p-8 overflow-auto">
      <div className="flex flex-col items-center w-full max-w-md">
        <Brand />
        <div className="w-full bg-slate-900 border border-slate-700 rounded-lg p-7 shadow-xl">
          <div className="text-lg font-semibold text-slate-100 mb-1">Connect to a database</div>
          <div className="text-sm text-slate-500 mb-5 leading-relaxed">Discover reachable Postgres servers on your network, or enter connection details manually.</div>

          <div className="flex gap-1 bg-slate-800 border border-slate-700 rounded-md p-1 mb-5">
            <button className={`flex-1 text-center py-1.5 rounded text-sm ${mode === "scan" ? "bg-teal-500/10 text-teal-400" : "text-slate-400"}`} onClick={() => switchMode("scan")}>Scan network</button>
            <button className={`flex-1 text-center py-1.5 rounded text-sm ${mode === "manual" ? "bg-teal-500/10 text-teal-400" : "text-slate-400"}`} onClick={() => switchMode("manual")}>Manual entry</button>
          </div>

          {mode === "scan" && (
            <>
              <div className="flex items-center justify-between mb-3">
                <button className={btnCls} onClick={scan} disabled={scanning}>
                  <Wifi size={14} className={scanning ? "animate-spin" : ""} />
                  {scanning ? "Scanning…" : "Scan network"}
                </button>
              </div>
              {scanning && <div className="flex items-center gap-2 text-slate-500 text-sm py-2 mb-2"><Radar size={15} className="animate-spin" />Probing your local network for Postgres servers…</div>}
              {scanError && <div className="text-rose-400 text-sm mb-3">{scanError}</div>}
              {scanned && foundServers.length === 0 && (
                <div className="text-slate-500 text-sm mb-4">No Postgres servers found on {subnet}.</div>
              )}
              {scanned && foundServers.length > 0 && (
                <>
                  <div className="flex items-center gap-2 bg-slate-800 border border-slate-700 focus-within:border-teal-500 rounded-md px-2.5 py-1.5 mb-2">
                    <Search size={13} className="text-slate-500" />
                    <input className="bg-transparent outline-none text-sm text-slate-100 w-full placeholder-slate-600" placeholder="Filter by host or name" value={filterQuery} onChange={e => setFilterQuery(e.target.value)} />
                  </div>
                  <div className="max-h-40 overflow-auto border border-slate-700 rounded-md mb-4">
                    {filteredServers.length === 0 ? (
                      <div className="text-slate-500 text-sm text-center py-4">No servers match "{filterQuery}".</div>
                    ) : (
                      filteredServers.map(s => (
                        <div key={`${s.host}:${s.port}`} className={`flex items-center gap-2.5 px-3 py-2.5 cursor-pointer border-b border-slate-700 last:border-b-0 hover:bg-slate-800 ${picked === `${s.host}:${s.port}` ? "bg-teal-500/10" : ""}`} onClick={() => pick(s)}>
                          <Server size={14} className="text-slate-500" />
                          <div>
                            <div className="font-mono text-sm text-slate-200">{s.host}:{s.port}</div>
                            <div className="text-slate-500 text-xs">{s.hostname ?? "no reverse DNS"}</div>
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                </>
              )}
              {picked && (
                <>
                  <div className="mb-3"><label className={labelCls}>Database</label><input className={inputCls} placeholder="billing" value={form.database} onChange={set("database")} /></div>
                  <div className="mb-3"><label className={labelCls}>Username</label><input className={inputCls} placeholder="postgres" value={form.user} autoComplete="username" onChange={set("user")} /></div>
                  <div className="mb-3"><PasswordField value={form.password} onChange={set("password")} /></div>
                </>
              )}
            </>
          )}

          {mode === "manual" && (
            <>
              <div className="flex gap-2.5 mb-3">
                <div className="flex-1"><label className={labelCls}>Host</label><input className={inputCls} placeholder="10.20.1.11" value={form.host} onChange={set("host")} /></div>
                <div className="w-20"><label className={labelCls}>Port</label><input className={inputCls} value={form.port} onChange={set("port")} /></div>
              </div>
              <div className="mb-3"><label className={labelCls}>Database</label><input className={inputCls} placeholder="billing" value={form.database} onChange={set("database")} /></div>
              <div className="flex gap-2.5 mb-3">
                <div className="flex-1"><label className={labelCls}>Username</label><input className={inputCls} placeholder="postgres" value={form.user} autoComplete="username" onChange={set("user")} /></div>
                <div className="flex-1"><PasswordField value={form.password} onChange={set("password")} /></div>
              </div>
              <div className="mb-3">
                <label className={labelCls}>SSL mode</label>
                <select className={inputCls} value={form.ssl} onChange={set("ssl")}>
                  <option value="disable">Disable — no encryption</option>
                  <option value="prefer">Prefer — encrypt if the server supports it</option>
                  <option value="require">Require — encrypted, certificate not verified</option>
                  <option value="verify-full">Verify full — encrypted, certificate &amp; hostname verified</option>
                </select>
              </div>
            </>
          )}

          <div className="flex items-center gap-3 my-4">
            <button className={btnCls} onClick={testConnection} disabled={testState === "testing"}>
              {testState === "testing" ? <Loader2 size={14} className="animate-spin" /> : <ShieldCheck size={14} />}
              Test connection
            </button>
            {testState === "ok" && <span className="flex items-center gap-1.5 text-emerald-400 text-sm"><CheckCircle2 size={15} />Connection succeeded</span>}
            {testState === "fail" && <span className="flex items-center gap-1.5 text-rose-400 text-sm"><XCircle size={15} />{testError || "Couldn't reach server"}</span>}
          </div>

          <button className="w-full flex items-center justify-center gap-2 bg-teal-500 text-slate-950 font-semibold py-2.5 rounded-md text-base hover:brightness-110 disabled:opacity-60" onClick={connect} disabled={connecting}>
            {connecting ? <Loader2 size={16} className="animate-spin" /> : <Link2 size={16} />}
            {connecting ? "Connecting…" : "Connect"}
          </button>
          {connectError && <div className="text-rose-400 text-sm mt-2.5">{connectError}</div>}
        </div>
        <div className="text-slate-600 text-sm mt-4">Sent only to the Postgres server you connect to — never stored</div>
      </div>
    </div>
  );
}
