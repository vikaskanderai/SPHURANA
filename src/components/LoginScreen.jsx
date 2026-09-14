import { useState } from "react";
import { Lock, User, Eye, EyeOff, CheckSquare, Square, Loader2 } from "lucide-react";
import { inputCls, labelCls } from "../lib/ui";
import { Brand } from "./Brand";
import { api } from "../lib/api";

export function LoginScreen({ onSuccess }) {
  const [user, setUser] = useState("");
  const [pwd, setPwd] = useState("");
  const [showPwd, setShowPwd] = useState(false);
  const [remember, setRemember] = useState(true);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (!user.trim() || !pwd.trim()) { setErr("Enter your username and password to continue."); return; }
    setErr(""); setBusy(true);
    try {
      await api.post("/auth/login", { username: user, password: pwd });
      onSuccess();
    } catch (e) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="w-full h-full flex items-center justify-center bg-slate-950 p-8">
      <div className="flex flex-col items-center w-full max-w-sm">
        <Brand />
        <div className="w-full bg-slate-900 border border-slate-700 rounded-lg p-7 shadow-xl">
          <div className="text-lg font-semibold text-slate-100 mb-1">Sign in</div>
          <div className="text-sm text-slate-500 mb-6 leading-relaxed">Sign in to manage your Postgres connections and diagnostics.</div>

          <div className="mb-4">
            <label className={labelCls}>Username</label>
            <div className="relative">
              <User size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" />
              <input className={`${inputCls} pl-9`} placeholder="vikas" value={user}
                onChange={e => setUser(e.target.value)} onKeyDown={e => e.key === "Enter" && submit()} />
            </div>
          </div>
          <div className="mb-4">
            <label className={labelCls}>Password</label>
            <div className="relative">
              <Lock size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" />
              <input className={`${inputCls} pl-9 pr-9`} type={showPwd ? "text" : "password"} placeholder="********" value={pwd}
                onChange={e => setPwd(e.target.value)} onKeyDown={e => e.key === "Enter" && submit()} />
              <button className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-500" onClick={() => setShowPwd(s => !s)}>
                {showPwd ? <EyeOff size={16} /> : <Eye size={16} />}
              </button>
            </div>
          </div>

          <label className="flex items-center gap-2 mb-5 cursor-pointer" onClick={() => setRemember(r => !r)}>
            {remember ? <CheckSquare size={16} className="text-teal-400" /> : <Square size={16} className="text-slate-500" />}
            <span className="text-sm text-slate-400">Keep me signed in on this device</span>
          </label>

          <button className="w-full flex items-center justify-center gap-2 bg-teal-500 text-slate-950 font-semibold py-2.5 rounded-md text-base hover:brightness-110 disabled:opacity-60" onClick={submit} disabled={busy}>
            {busy ? <Loader2 size={16} className="animate-spin" /> : <Lock size={16} />}
            {busy ? "Signing in…" : "Sign in"}
          </button>
          {err && <div className="text-rose-400 text-sm mt-2.5">{err}</div>}
        </div>
        <div className="text-slate-600 text-sm mt-4">Local credentials · no data leaves this machine</div>
      </div>
    </div>
  );
}
