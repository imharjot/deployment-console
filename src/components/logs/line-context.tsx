"use client";
// What was logged just before and after one line, by the same task or by the whole service, whatever the filter hides. It goes
// on in both directions, and the line itself is marked.
import { Loader2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { getJson } from "@/lib/client/api";
import { clock } from "@/lib/client/format";
import { useZone } from "@/lib/client/clock-zone";
import { levelOf, prettyLine } from "@/lib/logstore";
import type { LogContext, LogLine } from "@/lib/types";
import { Button, Segmented, cx } from "../ui";
import { levelText } from "./log-list";
import { lineParams, scopeParams, type LineRef, type LogScope } from "./view";

type Around = { lines: LogLine[]; anchor: number; older: string | null; newer: string | null };
type End = "older" | "newer";

export function LineContext({ scope, line }: { scope: LogScope; line: LineRef }) {
  const [whole, setWhole] = useState(false);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="border-b border-line px-4 py-2">
        <Segmented id="log-around" size="sm" value={whole ? "service" : "task"} onChange={(v) => setWhole(v === "service")} options={[{ value: "task", label: scope.group ? "This stream" : "This task" }, { value: "service", label: scope.group ? "Whole log group" : "All chosen services" }]} />
      </div>
      <Lines key={String(whole)} scope={scope} line={line} whole={whole} />
    </div>
  );
}

function Lines({ scope, line, whole }: { scope: LogScope; line: LineRef; whole: boolean }) {
  const zone = useZone();
  const [ctx, setCtx] = useState<Around | null>(null);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<End | null>(null);
  const [again, setAgain] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const marked = useRef<HTMLDivElement>(null);
  const height = useRef(0); // before older lines were put in front: the view stays on the lines it showed
  const params = JSON.stringify({ ...scopeParams(scope), ...(whole ? { around: "service" } : {}) });
  const about = JSON.stringify({ ...lineParams(line), limit: "50" });
  const read = useCallback((p: Record<string, string>, signal?: AbortSignal) => getJson<LogContext>(`/api/logs/context?${new URLSearchParams({ ...JSON.parse(params), ...p })}`, signal), [params]);

  useEffect(() => {
    const ac = new AbortController();
    read(JSON.parse(about), ac.signal).then(
      (p) => setCtx({ lines: p.lines, anchor: p.anchor ?? -1, older: p.older, newer: p.newer }),
      (e: Error) => !ac.signal.aborted && setError(e.message),
    );
    return () => ac.abort();
  }, [read, about, again]);
  const loaded = ctx !== null;
  useEffect(() => {
    marked.current?.scrollIntoView({ block: "center" });
  }, [loaded]);
  useEffect(() => {
    if (height.current && box.current) box.current.scrollTop += box.current.scrollHeight - height.current;
    height.current = 0;
  }, [ctx]);

  const more = async (end: End) => {
    const cursor = ctx?.[end];
    if (!cursor || busy) return;
    setBusy(end);
    setError(undefined);
    try {
      const p = await read({ cursor, limit: "100" });
      if (end === "older") height.current = box.current?.scrollHeight ?? 0;
      setCtx((c) => c && (end === "older"
        ? { ...c, lines: [...p.lines, ...c.lines], anchor: c.anchor < 0 ? -1 : c.anchor + p.lines.length, older: p.older }
        : { ...c, lines: [...c.lines, ...p.lines], newer: p.newer }));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  if (!ctx)
    return error ? (
      <div className="space-y-2 p-4 text-[13px] text-down"><p>{error}</p><Button size="sm" onClick={() => (setError(undefined), setAgain((n) => n + 1))}>Retry</Button></div>
    ) : (
      <div className="flex flex-1 items-center justify-center gap-2 text-[13px] text-fg-3"><Loader2 className="size-3.5 animate-spin" /> reading the lines around it…</div>
    );
  const edge = (end: End) => (
    <div className="flex h-9 items-center justify-center text-[12.5px] text-fg-3">
      {ctx[end] ? <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => void more(end)}>{busy === end && <Loader2 className="size-3 animate-spin" />}{end === "older" ? "Earlier lines" : "Later lines"}</Button> : end === "older" ? "the first line" : "the last line so far"}
    </div>
  );
  return (
    <div ref={box} className="min-h-0 flex-1 overflow-auto font-mono text-[12.5px]">
      {error && <p className="px-4 py-2 font-sans text-[13px] text-down">{error}</p>}
      {ctx.anchor < 0 && <p className="px-4 py-2 font-sans text-[13px] text-degraded">CloudWatch no longer returns the line itself; these are the lines of its time.</p>}
      {edge("older")}
      {ctx.lines.map(([ts, , msg], k) => (
        <div key={k} ref={k === ctx.anchor ? marked : undefined} aria-current={k === ctx.anchor || undefined} className={cx("flex gap-2 whitespace-pre-wrap break-all px-4 py-0.5", k === ctx.anchor ? "bg-[var(--log-mark)]" : "hover:bg-[var(--log-row-hover)]", levelText(levelOf(msg)))}>
          <span className="flex-none text-fg-3">{clock(ts, zone)}</span>
          <span className="min-w-0">{prettyLine(msg).slice(0, 4_000)}</span>
        </div>
      ))}
      {edge("newer")}
    </div>
  );
}
