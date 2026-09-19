import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, ChevronDown, Square, CheckSquare, Copy, Download, Loader2, PlayCircle, Search, AlertTriangle } from "lucide-react";
import { api } from "../lib/api";
import { btnCls, btnPrimaryCls, labelCls } from "../lib/ui";

const CATEGORIES = [
  { key: "tables", label: "Tables", type: "table" },
  { key: "views", label: "Views", type: "view" },
  { key: "functions", label: "Functions", type: "function" },
  { key: "procedures", label: "Stored Procedures", type: "procedure" },
  { key: "types", label: "Data Types", type: "type" },
  { key: "indexes", label: "Indexes", type: "index" },
];

const MIN_SIDEBAR_WIDTH = 220;
const MAX_SIDEBAR_WIDTH = 720;
const DEFAULT_SIDEBAR_WIDTH = 288;

const DOWNLOAD_EXTENSIONS = ["sql", "txt"];

export function ScriptGenModule() {
  const [databases, setDatabases] = useState([]);
  const [selectedDb, setSelectedDb] = useState("");
  const [tree, setTree] = useState({});
  const [treeError, setTreeError] = useState("");
  const [loadingTree, setLoadingTree] = useState(false);
  const [search, setSearch] = useState("");
  const [expandedSchemas, setExpandedSchemas] = useState({});
  const [expandedCategories, setExpandedCategories] = useState({});
  const [checked, setChecked] = useState({}); // key -> { schema, name, type }
  const [sql, setSql] = useState("");
  const [destructive, setDestructive] = useState([]);
  const [generating, setGenerating] = useState(false);
  const [genError, setGenError] = useState("");
  const [copied, setCopied] = useState(false);
  const [sidebarWidth, setSidebarWidth] = useState(DEFAULT_SIDEBAR_WIDTH);
  const [downloadExt, setDownloadExt] = useState("sql");

  const outerRef = useRef(null);
  const resizingRef = useRef(false);

  useEffect(() => {
    api.get("/db/status").then(status => { if (status.primary) setSelectedDb(status.primary.database); }).catch(() => {});
    api.get("/db/databases").then(res => setDatabases(res.databases)).catch(() => {});
  }, []);

  useEffect(() => {
    if (!selectedDb) return;
    let cancelled = false;
    setLoadingTree(true); setTreeError(""); setChecked({}); setSql(""); setDestructive([]); setGenError(""); setSearch("");
    api.get(`/schema/tree?db=${encodeURIComponent(selectedDb)}`)
      .then(res => {
        if (cancelled) return;
        setTree(res.schema);
        setExpandedSchemas(Object.fromEntries(Object.keys(res.schema).map(s => [s, true])));
        setExpandedCategories({});
      })
      .catch(e => !cancelled && setTreeError(e.message))
      .finally(() => !cancelled && setLoadingTree(false));
    return () => { cancelled = true; };
  }, [selectedDb]);

  // Drag-to-resize: width tracks the pointer relative to the panel's own left
  // edge, so it works no matter where else on the page the panel sits.
  const startResize = (e) => {
    e.preventDefault();
    resizingRef.current = true;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  };

  useEffect(() => {
    const onMove = (e) => {
      if (!resizingRef.current || !outerRef.current) return;
      const left = outerRef.current.getBoundingClientRect().left;
      setSidebarWidth(Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, e.clientX - left)));
    };
    const onUp = () => {
      if (!resizingRef.current) return;
      resizingRef.current = false;
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, []);

  const term = search.trim().toLowerCase();
  const searching = term.length > 0;

  // While searching, only names matching the term survive, and every
  // schema/category that still has something in it is force-expanded so
  // matches don't stay hidden behind manual collapse state.
  const filteredTree = useMemo(() => {
    if (!searching) return tree;
    const out = {};
    for (const [schema, objs] of Object.entries(tree)) {
      const filtered = {};
      let any = false;
      for (const cat of CATEGORIES) {
        const names = (objs[cat.key] || []).filter(n => n.toLowerCase().includes(term));
        filtered[cat.key] = names;
        if (names.length) any = true;
      }
      if (any) out[schema] = filtered;
    }
    return out;
  }, [tree, searching, term]);

  const toggle = (key, schema, name, type) => {
    setChecked(c => {
      const next = { ...c };
      if (next[key]) delete next[key];
      else next[key] = { schema, name, type };
      return next;
    });
  };
  const toggleSchema = (s) => setExpandedSchemas(e => ({ ...e, [s]: !e[s] }));
  const toggleCategory = (k) => setExpandedCategories(e => ({ ...e, [k]: !e[k] }));
  const selectedObjects = Object.values(checked);

  const generate = async () => {
    setGenerating(true); setGenError(""); setSql(""); setDestructive([]);
    try {
      const res = await api.post("/schema/ddl", { db: selectedDb, objects: selectedObjects });
      setSql(res.sql);
      setDestructive(res.destructive || []);
    } catch (e) { setGenError(e.message); }
    finally { setGenerating(false); }
  };

  const copy = () => {
    navigator.clipboard.writeText(sql).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  };

  const download = () => {
    const blob = new Blob([sql], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `script.${downloadExt}`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="flex h-full" ref={outerRef}>
      <div style={{ width: sidebarWidth }} className="flex flex-col flex-shrink-0 min-w-0">
        <div className="p-3.5 pb-0 flex-shrink-0">
          <label className={labelCls}>Database</label>
          <select
            className="w-full bg-slate-800 border border-slate-700 text-slate-100 px-2.5 py-1.5 rounded-md text-sm outline-none focus:border-teal-500 mb-3"
            value={selectedDb}
            onChange={e => setSelectedDb(e.target.value)}
          >
            {databases.map(db => <option key={db} value={db}>{db}</option>)}
          </select>

          <div className="relative mb-3 flex items-center bg-slate-800 border border-slate-700 rounded-md focus-within:border-teal-500">
            <Search size={14} className="text-slate-500 ml-2.5 flex-shrink-0" />
            <input
              className="w-full bg-transparent text-slate-100 placeholder-slate-500 px-2 py-1.5 text-sm outline-none"
              placeholder="Search objects…"
              value={search}
              onChange={e => setSearch(e.target.value)}
            />
          </div>

          {selectedObjects.length > 0 && (
            <div className="flex items-center justify-between mb-2 -mt-1">
              <span className="text-slate-500 text-xs">{selectedObjects.length} selected</span>
              <button className="text-teal-400 hover:text-teal-300 text-xs underline-offset-2 hover:underline" onClick={() => setChecked({})}>
                Deselect all
              </button>
            </div>
          )}
        </div>

        <div className="flex-1 overflow-auto min-h-0">
          {/* Padding lives on this inner wrapper, not the scrolling element
              itself — browsers unreliably honor a scroll container's own
              trailing padding once you've scrolled to the end of its
              content, which left long names sitting flush against the
              scrollbar. A child's padding doesn't have that problem. */}
          <div className="pl-3.5 pr-8 pb-3.5">
            {loadingTree && <div className="text-slate-500 text-sm flex items-center gap-2 py-2"><Loader2 size={14} className="animate-spin" />Loading schema…</div>}
            {treeError && <div className="text-rose-400 text-sm py-2">{treeError}</div>}
            {!loadingTree && !treeError && Object.keys(filteredTree).length === 0 && (
              <div className="text-slate-500 text-sm py-2">{searching ? "No objects match." : "No user schemas found."}</div>
            )}

            {!loadingTree && !treeError && Object.entries(filteredTree).map(([schema, objs]) => (
              <div key={schema}>
                <div className="flex items-center gap-1.5 py-1.5 px-1 cursor-pointer text-slate-400 font-medium text-sm whitespace-nowrap w-max min-w-full hover:bg-slate-800 rounded" onClick={() => toggleSchema(schema)}>
                  {(searching || expandedSchemas[schema]) ? <ChevronDown size={14} className="flex-shrink-0" /> : <ChevronRight size={14} className="flex-shrink-0" />}
                  {schema}
                </div>
                {(searching || expandedSchemas[schema]) && CATEGORIES.map(cat => {
                  const names = objs[cat.key] || [];
                  if (names.length === 0) return null;
                  const catKey = `${schema}.${cat.key}`;
                  const catExpanded = searching || expandedCategories[catKey];
                  return (
                    <div key={catKey}>
                      <div className="flex items-center gap-1.5 py-1 pl-4 cursor-pointer text-slate-500 text-sm uppercase tracking-wide whitespace-nowrap w-max min-w-full hover:bg-slate-800 rounded" onClick={() => toggleCategory(catKey)}>
                        {catExpanded ? <ChevronDown size={13} className="flex-shrink-0" /> : <ChevronRight size={13} className="flex-shrink-0" />}
                        {cat.label}
                        <span className="ml-6 normal-case text-slate-600">{names.length}</span>
                      </div>
                      {catExpanded && names.map(name => {
                        const key = `${schema}.${cat.key}.${name}`;
                        return (
                          <div key={key} className="flex items-center gap-1.5 py-1.5 pl-8 cursor-pointer text-sm whitespace-nowrap w-max min-w-full hover:bg-slate-800 rounded" onClick={() => toggle(key, schema, name, cat.type)}>
                            {checked[key] ? <CheckSquare size={14} className="text-teal-400 flex-shrink-0" /> : <Square size={14} className="text-slate-500 flex-shrink-0" />}
                            <span className="font-mono text-sm">{name}</span>
                          </div>
                        );
                      })}
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        </div>
      </div>

      <div
        onMouseDown={startResize}
        className="w-1.5 flex-shrink-0 cursor-col-resize bg-slate-800 hover:bg-teal-500/50 active:bg-teal-500/70 transition-colors"
        title="Drag to resize"
      />

      <div className="flex-1 flex flex-col min-w-0">
        <div className="flex items-center justify-between px-4 py-2.5 border-b border-slate-700">
          <span className="text-slate-500 text-sm">{selectedObjects.length} object{selectedObjects.length === 1 ? "" : "s"} selected</span>
          <div className="flex gap-2">
            <button className={btnPrimaryCls} onClick={generate} disabled={selectedObjects.length === 0 || generating}>
              {generating ? <Loader2 size={14} className="animate-spin" /> : <PlayCircle size={14} />}
              {generating ? "Generating…" : "Generate"}
            </button>
            <button className={btnCls} onClick={copy} disabled={!sql}><Copy size={14} />{copied ? "Copied" : "Copy"}</button>
            <div className="flex">
              <select
                className="bg-slate-800 border border-slate-700 border-r-0 text-slate-200 px-2 rounded-l-md text-sm outline-none focus:border-teal-500 disabled:opacity-40"
                value={downloadExt}
                onChange={e => setDownloadExt(e.target.value)}
                disabled={!sql}
                title="File type"
              >
                {DOWNLOAD_EXTENSIONS.map(ext => <option key={ext} value={ext}>.{ext}</option>)}
              </select>
              <button className={`${btnCls} rounded-l-none`} onClick={download} disabled={!sql}><Download size={14} />Download</button>
            </div>
          </div>
        </div>
        <div className="flex-1 overflow-auto p-5 font-mono text-sm leading-6 whitespace-pre-wrap">
          {genError && <div className="text-rose-400 mb-3 font-sans">{genError}</div>}
          {destructive.length > 0 && (
            <div className="flex items-start gap-2.5 bg-amber-500/10 border border-amber-500/40 text-amber-300 text-sm rounded-md px-3.5 py-3 mb-3 font-sans whitespace-normal">
              <AlertTriangle size={16} className="flex-shrink-0 mt-0.5" />
              <div>
                <div className="font-medium">
                  {destructive.length} object{destructive.length === 1 ? "" : "s"} will be dropped and recreated on every run
                </div>
                <div className="text-amber-300/80 mt-0.5">
                  Unlike tables and indexes, Postgres has no <code className="font-mono">IF NOT EXISTS</code> form for{" "}
                  {[...new Set(destructive.map(d => `${d.type}s`))].join(", ")} — re-running this script DROPs{" "}
                  {destructive.map(d => `${d.schema}.${d.name}`).join(", ")} (losing any GRANTs) before recreating {destructive.length === 1 ? "it" : "them"}.
                </div>
              </div>
            </div>
          )}
          {!sql && !genError && <div className="text-slate-500">Select one or more objects on the left, then click Generate.</div>}
          {sql}
        </div>
      </div>
    </div>
  );
}
