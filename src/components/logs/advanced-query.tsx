"use client";
// A query in CloudWatch's own language, over the services and the time range chosen above. Rows that are log lines are shown as
// lines; anything else is a table, with bars when it counts over time.
import { Loader2, Play, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { getJson, postJson } from "@/lib/client/api";
import { stamp, stampShort } from "@/lib/client/format";
import { useZone } from "@/lib/client/clock-zone";
import { binFor } from "@/lib/logplan";
import { LogStore, type Level } from "@/lib/logstore";
import type { TimeRange } from "@/lib/timerange";
import type { InsightsResult, LogWindow } from "@/lib/types";
import { Button, IconButton, cx } from "../ui";
import { windowText } from "./coverage";
import { ExportMenu } from "./export-menu";
import { columnsOf, countText, forCloudWatch, insightsTime, linesOf, QUERY_PRESETS, queryFromFilter, seriesOf } from "./insights";
import { FixedLines } from "./static-log";
import { windowOf, type LogScope } from "./view";

const WAIT_MS = 90_000;
const pause = (ms: number, signal: AbortSignal) => new Promise<void>((done) => {
  const t = setTimeout(done, ms);
  signal.addEventListener("abort", () => (clearTimeout(t), done()), { once: true });
});

interface Answer {
  result: InsightsResult;
  query: string; // as it was sent
  window: LogWindow;
}

export function AdvancedQuery({ scope, range, q, level, text: draft, onText, onRun, onClose }: {
  scope: LogScope;
  range: TimeRange;
  q: string; // the page's filter, to start from
  level: Level;
  text: string; // kept by the page, so closing this or changing the services doesn't lose it
  onText(text: string): void;
  onRun(): void;
  onClose(): void;
}) {
  const [busy, setBusy] = useState<number | null>(null); // since when
  const [error, setError] = useState<string>();
  const [answer, setAnswer] = useState<Answer | null>(null);
  const running = useRef<AbortController | null>(null);
  useEffect(() => () => running.current?.abort(), []);
  const window = windowOf(range, 0); // only its length is used
  const bin = binFor(window.to - window.from).text;

  const run = async () => {
    if (!draft.trim()) return;
    running.current?.abort();
    const ac = (running.current = new AbortController());
    const w = windowOf(range);
    setBusy(Date.now());
    setError(undefined);
    setAnswer(null); // never the last query's rows under this one
    onRun();
    try {
      const sent = forCloudWatch(draft);
      const { id } = await postJson<{ id: string }>("/api/logs/insights", { ...(scope.group !== undefined ? { group: scope.group } : { env: scope.env, services: scope.services }), query: sent, start: w.from, end: w.to });
      for (const until = Date.now() + WAIT_MS; Date.now() < until; await pause(700, ac.signal)) {
        if (ac.signal.aborted) return;
        const result = await getJson<InsightsResult>(`/api/logs/insights/${id}`, ac.signal);
        if (result.status === "Complete") return setAnswer({ result, query: sent, window: w });
        if (!["Scheduled", "Running", "Unknown"].includes(result.status)) throw new Error(`CloudWatch ended the query: ${result.status.toLowerCase()}`);
      }
      throw new Error("The query is still running after 90 seconds. Choose a shorter range or fewer services.");
    } catch (e) {
      if (!ac.signal.aborted) setError((e as Error).message);
    } finally {
      if (running.current === ac) setBusy(null);
    }
  };
  const start = (preset: string) => {
    onText(preset);
    setError(undefined);
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="space-y-2 border-b border-line p-3">
        <div className="flex items-start justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="mr-1 text-[13.5px] font-medium">Advanced query</span>
            {(q || level > 0) && <Preset onClick={() => start(queryFromFilter(q, level))}>From the filter</Preset>}
            {QUERY_PRESETS.map((p) => <Preset key={p.label} on={draft === p.text(bin)} onClick={() => start(p.text(bin))}>{p.label}</Preset>)}
          </div>
          <IconButton label="Close the advanced query" onClick={onClose} className="-mr-1 -mt-1"><X className="size-4" /></IconButton>
        </div>
        <textarea
          value={draft}
          onChange={(e) => onText(e.target.value)}
          onKeyDown={(e) => (e.metaKey || e.ctrlKey) && e.key === "Enter" && void run()}
          rows={5}
          autoFocus
          spellCheck={false}
          aria-label="Logs Insights query"
          placeholder={"fields @timestamp, @message\n| where level:>=error timeout\n| sort @timestamp desc"}
          className="block max-h-[40dvh] w-full resize-y rounded-lg border border-line bg-panel-2 p-2.5 font-mono text-[13px] leading-relaxed outline-none focus:border-accent"
        />
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[12.5px] text-fg-3">
          <Button size="sm" variant="primary" onClick={() => void run()} disabled={busy !== null || !draft.trim()} tip={draft.trim() ? undefined : "Write a query or pick one above"}>
            {busy !== null ? <Loader2 className="size-3.5 animate-spin" /> : <Play className="size-3.5" />} Run
          </Button>
          <span><code className="font-mono text-fg-2">where</code> takes the filters of this page; the rest is CloudWatch&apos;s <a href="https://docs.aws.amazon.com/AmazonCloudWatch/latest/logs/CWL_QuerySyntax.html" target="_blank" rel="noreferrer" className="text-accent hover:underline">query language</a>. It bills what a query scans.</span>
        </div>
        {error && <p role="alert" className="text-[13px] text-down">{error}</p>}
      </div>
      {busy !== null ? <Middle><Loader2 className="size-3.5 animate-spin" /> CloudWatch is running the query…</Middle> : answer ? <Results key={answer.window.to} {...answer} scope={scope} /> : <Middle>{!error && "The rows appear here."}</Middle>}
    </div>
  );
}

const Middle = ({ children }: { children: React.ReactNode }) => <div className="flex flex-1 items-center justify-center gap-2 p-6 text-[13px] text-fg-3">{children}</div>;

function Preset({ on, onClick, children }: { on?: boolean; onClick(): void; children: React.ReactNode }) {
  return <button onClick={onClick} aria-pressed={on} className={cx("rounded-md border px-2 py-0.5 text-[12.5px] pointer-coarse:py-1.5", on ? "border-accent/50 bg-accent-soft text-accent" : "border-line text-fg-2 hover:border-line-strong hover:text-fg")}>{children}</button>;
}

function Results({ result, query, window: w, scope }: Answer & { scope: LogScope }) {
  const zone = useZone();
  const { rows, stats } = result;
  const store = useMemo(() => {
    const got = linesOf(rows);
    if (!got) return null;
    const s = new LogStore(undefined, undefined, { selected: true });
    s.append(got.lines, got.streams);
    return s;
  }, [rows]);
  const cols = useMemo(() => columnsOf(rows), [rows]);
  const series = useMemo(() => seriesOf(rows, w), [rows, w]);
  // CloudWatch answers in UTC; every other time on the page is in the zone the viewer chose.
  const cell = (v: string | undefined) => (Number.isFinite(insightsTime(v)) ? stamp(insightsTime(v), zone) : v);
  const max = Math.max(1, ...(series?.bars.map((b) => b.v) ?? []));
  return (
    <>
      <div className="flex min-h-9 flex-wrap items-center gap-x-3 border-b border-line px-3 text-[13px] text-fg-2">
        <span className="tabular-nums">{[countText(result, query), windowText(w, undefined, zone), ...(stats ? [`${stats.recordsScanned.toLocaleString()} lines and ${(stats.bytesScanned / 1e6).toFixed(1)} MB scanned`] : [])].join(" · ")}</span>
        {store && <ExportMenu store={store} name="query" className="ml-auto" />}
      </div>
      {store ? <FixedLines store={store} scope={scope} /> : !rows.length ? <Middle>No rows in this time range.</Middle> : (
        <div className="min-h-0 flex-1 overflow-auto">
          {series && (
            <div className="flex h-32 items-end gap-px px-3 pt-3" role="img" aria-label={`${series.label} over time; the numbers are in the table below`}>
              {series.bars.map((b) => <div key={b.t} title={`${stampShort(b.t, zone)}: ${b.v.toLocaleString()}`} className="flex h-full min-w-0 flex-1 items-end hover:bg-panel-3"><div className="w-full rounded-t-[2px] bg-[var(--series-1)]" style={{ height: `${(b.v / max) * 100}%` }} /></div>)}
            </div>
          )}
          <table className="mt-2 w-full text-[13px]">
            <thead className="sticky top-0 bg-panel text-left text-fg-3"><tr>{cols.map((c) => <th key={c} className="border-b border-line px-3 py-1.5 font-medium">{c}</th>)}</tr></thead>
            <tbody className="font-mono text-[12.5px]">
              {rows.map((r, i) => <tr key={i} className="border-b border-line/60 hover:bg-panel-2">{cols.map((c) => <td key={c} className="max-w-[560px] truncate px-3 py-1" title={r[c]}>{cell(r[c])}</td>)}</tr>)}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
