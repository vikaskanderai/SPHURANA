import { useState, useRef } from "react";
import { PlayCircle, Download, GitCompare, PlusCircle, MinusCircle, Circle, Loader2, Copy } from "lucide-react";
import { api } from "../lib/api";
import { btnCls, btnPrimaryCls } from "../lib/ui";
import { ChangeBadge } from "./Badge";
import { ConnCard } from "./ConnCard";

// Same three-way split as the migration script's own phases, just grouped
// for display instead of ordered into one script. Objects within each
// section stay in the DataType → Table → Index → View → Function →
// Stored Procedure order the backend already sorted them into.
const SECTIONS = [
  { change: "added", label: "New", icon: PlusCircle, iconCls: "text-emerald-400" },
  { change: "modified", label: "Modified", icon: Circle, iconCls: "text-amber-400" },
  { change: "removed", label: "Deleted", icon: MinusCircle, iconCls: "text-rose-400" },
];

// Turns a flat unified diff (m: "+"/"-"/" ") into row pairs for a side-by-side
// view: a run of removed lines immediately followed by a run of added lines
// gets paired up index-by-index (padding the shorter side with an empty
// cell), so a changed line lands on the same row as its replacement instead
// of just appearing in sequence.
function buildSideBySide(lines) {
  const rows = [];
  let leftNo = 0, rightNo = 0;
  let i = 0;
  while (i < lines.length) {
    if (lines[i].m === " ") {
      leftNo++; rightNo++;
      rows.push({ left: lines[i].t, leftType: "same", leftLineNo: leftNo, right: lines[i].t, rightType: "same", rightLineNo: rightNo });
      i++;
      continue;
    }
    const removed = [];
    while (i < lines.length && lines[i].m === "-") { removed.push(lines[i].t); i++; }
    const added = [];
    while (i < lines.length && lines[i].m === "+") { added.push(lines[i].t); i++; }
    const max = Math.max(removed.length, added.length);
    for (let k = 0; k < max; k++) {
      const hasLeft = k < removed.length, hasRight = k < added.length;
      if (hasLeft) leftNo++;
      if (hasRight) rightNo++;
      rows.push({
        left: hasLeft ? removed[k] : null, leftType: hasLeft ? "removed" : "empty", leftLineNo: hasLeft ? leftNo : null,
        right: hasRight ? added[k] : null, rightType: hasRight ? "added" : "empty", rightLineNo: hasRight ? rightNo : null,
      });
    }
  }
  return rows;
}

// A bolder fill than a typical inline diff, plus a solid gutter bar — the
// point is for a whole run of changed lines to read as one obvious block at
// a glance, not something you have to squint at line-by-line to notice.
// "empty" gets a flat grey wash — enough to read as a deliberate gap rather
// than unstyled blank space, without the busier diagonal-hatch texture
// becoming its own visual noise over a tall run of empty rows.
const cellCls = {
  same: "text-slate-400 border-l-2 border-transparent",
  removed: "bg-rose-500/20 text-rose-300 border-l-2 border-rose-500",
  added: "bg-emerald-500/20 text-emerald-300 border-l-2 border-emerald-500",
  empty: "border-l-2 border-transparent bg-slate-500/20",
};

export function SchemaDiffModule() {
  const [source, setSource] = useState(null);
  const [target, setTarget] = useState(null);
  const [comparing, setComparing] = useState(false);
  const [compareError, setCompareError] = useState("");
  const [diffs, setDiffs] = useState(null);
  const [migrationSql, setMigrationSql] = useState("");
  const [selected, setSelected] = useState(null);
  const [copied, setCopied] = useState(false);
  const bothConnected = source && target;

  // Long lines need to scroll horizontally within their own side only — not
  // bleed into the other column — but the two sides still have to move
  // together vertically. Two independently-scrollable panes, with a guard
  // flag so mirroring scrollTop between them doesn't ping-pong.
  const leftPaneRef = useRef(null);
  const rightPaneRef = useRef(null);
  const syncingRef = useRef(null);
  const onLeftScroll = () => {
    if (syncingRef.current === "right") return;
    syncingRef.current = "left";
    if (rightPaneRef.current) rightPaneRef.current.scrollTop = leftPaneRef.current.scrollTop;
    syncingRef.current = null;
  };
  const onRightScroll = () => {
    if (syncingRef.current === "left") return;
    syncingRef.current = "right";
    if (leftPaneRef.current) leftPaneRef.current.scrollTop = rightPaneRef.current.scrollTop;
    syncingRef.current = null;
  };

  const compare = async () => {
    setComparing(true);
    setCompareError("");
    setDiffs(null);
    setMigrationSql("");
    try {
      const res = await api.post("/diff/compare", { source, target });
      const withKeys = res.diffs.map(d => ({ ...d, __key: `${d.type}.${d.name}` }));
      setDiffs(withKeys);
      setMigrationSql(res.migrationSql);
      setSelected(withKeys[0]?.__key ?? null);
    } catch (e) {
      setCompareError(e.message);
    } finally {
      setComparing(false);
    }
  };

  const resetCompare = () => {
    setDiffs(null);
    setMigrationSql("");
    setCompareError("");
    setSelected(null);
  };

  const copyMigration = () => {
    navigator.clipboard.writeText(migrationSql).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  };

  const downloadMigration = () => {
    const blob = new Blob([migrationSql], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "migration.sql";
    a.click();
    URL.revokeObjectURL(url);
  };

  const selectedObj = diffs?.find(d => d.__key === selected);
  const sideBySideRows = selectedObj ? buildSideBySide(selectedObj.lines) : [];

  return (
    <>
      <div className="flex gap-3.5 mb-4">
        <ConnCard label="Source" conn={source} onConnect={c => { setSource(c); resetCompare(); }} onDisconnect={() => { setSource(null); resetCompare(); }} />
        <ConnCard label="Target" conn={target} onConnect={c => { setTarget(c); resetCompare(); }} onDisconnect={() => { setTarget(null); resetCompare(); }} />
      </div>

      <div className="flex items-center gap-2.5 mb-3.5">
        <button className={btnPrimaryCls} disabled={!bothConnected || comparing} onClick={compare}>
          {comparing ? <Loader2 size={14} className="animate-spin" /> : <PlayCircle size={14} />}
          {comparing ? "Comparing…" : "Compare"}
        </button>
        {diffs && (
          <span className="text-slate-500 text-sm">
            {diffs.length === 0 ? "No differences found." : `${diffs.length} object${diffs.length === 1 ? "" : "s"} differ`}
          </span>
        )}
        <div className="ml-auto flex gap-2">
          <button className={btnCls} disabled={!migrationSql} onClick={copyMigration}><Copy size={14} />{copied ? "Copied" : "Copy migration"}</button>
          <button className={btnCls} disabled={!migrationSql} onClick={downloadMigration}><Download size={14} />Download migration script</button>
        </div>
      </div>

      {compareError && (
        <div className="border border-rose-500/40 bg-rose-500/10 text-rose-400 text-sm rounded-md px-4 py-3 mb-3.5">{compareError}</div>
      )}

      {!diffs && !compareError ? (
        <div className="border border-slate-700 rounded-md flex flex-col items-center justify-center gap-2.5 text-slate-500 text-sm text-center h-64 px-8">
          {comparing ? <Loader2 size={24} className="text-slate-600 animate-spin" /> : <GitCompare size={24} className="text-slate-600" />}
          {comparing ? "Comparing schemas…" : bothConnected ? "Ready — click Compare to diff these two databases." : "Connect both a source and a target database to run a comparison."}
        </div>
      ) : diffs && diffs.length === 0 ? (
        <div className="border border-slate-700 rounded-md flex flex-col items-center justify-center gap-2.5 text-slate-500 text-sm text-center h-64 px-8">
          <GitCompare size={24} className="text-slate-600" />
          Source and target schemas are identical.
        </div>
      ) : diffs && diffs.length > 0 ? (
        <div className="flex border border-slate-700 rounded-md overflow-hidden h-96">
          <div className="w-72 border-r border-slate-700 overflow-auto flex-shrink-0">
            {SECTIONS.map(({ change, label, icon: Icon, iconCls }) => {
              const items = diffs.filter(o => o.change === change);
              if (items.length === 0) return null;
              return (
                <div key={change}>
                  <div className="flex items-center gap-2 px-3 py-1.5 bg-slate-800/70 border-b border-slate-700 sticky top-0">
                    <Icon size={13} className={`${iconCls} flex-shrink-0`} fill={change === "modified" ? "currentColor" : "none"} />
                    <span className="text-xs font-semibold uppercase tracking-wide text-slate-300">{label}</span>
                    <span className="text-slate-500 text-xs ml-auto">{items.length}</span>
                  </div>
                  {items.map(o => (
                    <div key={o.__key} className={`flex items-center gap-2 pl-6 pr-3 py-2 cursor-pointer border-b border-slate-700 last:border-b-0 hover:bg-slate-800 ${selected === o.__key ? "bg-teal-500/10 border-l-2 border-l-teal-400" : ""}`} onClick={() => setSelected(o.__key)}>
                      <span className="font-mono text-sm flex-1 truncate">{o.name}</span>
                      <span className="text-slate-500 text-xs uppercase flex-shrink-0">{o.type}</span>
                    </div>
                  ))}
                </div>
              );
            })}
          </div>
          <div className="flex-1 flex flex-col min-w-0 min-h-0">
            {selectedObj && (
              <>
                <div className="px-4 py-2.5 border-b border-slate-700 font-mono text-sm text-slate-400 flex items-center gap-2.5 flex-shrink-0">
                  {selectedObj.name} <ChangeBadge change={selectedObj.change} />
                </div>
                <div className="flex border-b border-slate-700 flex-shrink-0">
                  <div className="flex-1 min-w-0 px-3 py-1.5 text-xs uppercase tracking-wide text-slate-500 font-medium truncate">Source — {source?.name}</div>
                  <div className="flex-1 min-w-0 px-3 py-1.5 text-xs uppercase tracking-wide text-slate-500 font-medium truncate border-l border-slate-700">Target — {target?.name}</div>
                </div>
                <div className="flex-1 flex min-w-0 min-h-0">
                  {/* overflow-scroll (not auto) on both panes so the scrollbar
                      gutter is always reserved, whether or not that specific
                      pane's content actually needs it — otherwise one pane
                      having a scrollbar and the other not made their content
                      widths drift out of alignment with each other. */}
                  <div ref={leftPaneRef} onScroll={onLeftScroll} className="flex-1 min-w-0 overflow-scroll">
                    {/* Sized to the widest row in this pane (not per-row) so
                        every row's highlight spans the full scrollable width
                        — otherwise a short line's background stops at its
                        own text instead of matching its longer neighbors,
                        leaving visible gaps once scrolled right. */}
                    <div className="w-max min-w-full">
                      {sideBySideRows.map((row, i) => (
                        <div key={i} className="flex font-mono text-sm leading-6 h-6 w-full">
                          <div className="w-8 text-right pr-2 text-slate-600 select-none flex-shrink-0">{row.leftLineNo ?? ""}</div>
                          <div className={`flex-1 pl-2 pr-3 whitespace-pre ${cellCls[row.leftType]}`}>{row.left ?? " "}</div>
                        </div>
                      ))}
                    </div>
                  </div>
                  <div className="w-px bg-slate-700 flex-shrink-0" />
                  <div ref={rightPaneRef} onScroll={onRightScroll} className="flex-1 min-w-0 overflow-scroll">
                    <div className="w-max min-w-full">
                      {sideBySideRows.map((row, i) => (
                        <div key={i} className="flex font-mono text-sm leading-6 h-6 w-full">
                          <div className="w-8 text-right pr-2 text-slate-600 select-none flex-shrink-0">{row.rightLineNo ?? ""}</div>
                          <div className={`flex-1 pl-2 pr-3 whitespace-pre ${cellCls[row.rightType]}`}>{row.right ?? " "}</div>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      ) : null}
    </>
  );
}
