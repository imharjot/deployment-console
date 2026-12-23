"use client";
// Who did what: one row per action, newest first, filtered on the server so a filter reaches the whole log. A row opens
// what was changed and the two entries it is made of. The filters, the range and the open row are in the URL.
import { AnimatePresence } from "motion/react";
import { ChevronRight, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import useSWR from "swr";
import useSWRInfinite from "swr/infinite";
import { Loaded } from "@/components/loaded";
import { Sheet, useFresh } from "@/components/motion";
import { TimeRangePicker, useTimeRange } from "@/components/time-range";
import { Button, Chip, CopyButton, Empty, IconButton, Segmented, Skeleton, Time, cx } from "@/components/ui";
import { paramLines } from "@/lib/audit-rules";
import { loadedAt, trackedJson, useEnvList } from "@/lib/client/env";
import { useZone } from "@/lib/client/clock-zone";
import { asOf, auditRegion, duration } from "@/lib/client/format";
import { regionLabel, useRegions } from "@/lib/client/region";
import { useUrlState } from "@/lib/client/url-state";
import { DAY_MIN, MAX_RANGE_MS, last, rangeLabel, rangeToParams, type TimeRange } from "@/lib/timerange";
import type { AuditLogPage, AuditOperation, EnvInfo } from "@/lib/types";
import { DataTable, type Column } from "../_components/data-table";
import { SearchField, SelectField } from "../_components/fields";
import { Page, PageHeader, SectionTitle } from "../_components/page-frame";

const RESULT: Record<AuditOperation["outcome"], { tone: "ok" | "bad" | "warn" | "accent"; label: string; hint?: string }> = {
  ok: { tone: "ok", label: "ok" },
  error: { tone: "bad", label: "error" },
  // The request may or may not have reached AWS (a timeout after sending, a console restart mid-change).
  unknown: { tone: "warn", label: "unknown", hint: "AWS may or may not have made this change. Check the resource before trying again." },
  running: { tone: "accent", label: "in progress" },
  unrecorded: { tone: "warn", label: "no result recorded", hint: "The console wrote down that it was about to do this, and never what came of it. Check the resource." },
};

function Result({ o }: { o: AuditOperation }) {
  const r = RESULT[o.outcome];
  return (
    <span className="inline-flex flex-wrap items-center justify-end gap-1">
      <span title={r.hint}><Chip tone={r.tone}>{r.label}</Chip></span>
      {o.outcome === "ok" && o.verify === "verified" && <Chip tone="ok">verified</Chip>}
      {o.outcome === "ok" && o.verify === "failed" && <span title={o.verifyDetail}><Chip tone="bad">did not stabilise</Chip></span>}
      {o.outcome === "ok" && o.verify === null && <Chip tone="accent">AWS accepted, verifying</Chip>}
    </span>
  );
}

function EnvChip({ id, envs }: { id: string; envs?: EnvInfo[] }) {
  const e = envs?.find((x) => x.id === id);
  return id ? <Chip tone={e?.protected ? "bad" : "muted"}>{e?.label ?? id}</Chip> : null;
}

// Card (narrow): action and result on top, the target, who and when, then the reason.
const columns = (envs: EnvInfo[] | undefined, multi: boolean, home: string | undefined, open: (id: string) => void): Column<AuditOperation>[] => [
  { key: "when", header: "When", slot: "meta", className: "whitespace-nowrap text-fg-2", cell: (o) => <Time at={o.at} /> },
  { key: "who", header: "Who", slot: "meta", className: "@min-2xl:min-w-40 @max-2xl:[overflow-wrap:anywhere]", cell: (o) => o.user },
  {
    key: "action", header: "Action", slot: "title", className: "@min-2xl:whitespace-nowrap",
    cell: (o) => (
      <button type="button" onClick={() => open(o.id)} className="group inline-flex items-center gap-1 text-left pointer-coarse:min-h-10" aria-label={`Details of ${o.action} on ${o.target || "the console"}`}>
        <Chip mono>{o.action}</Chip>
        <ChevronRight className="size-3.5 text-fg-3 transition-colors group-hover:text-fg" aria-hidden />
      </button>
    ),
  },
  {
    key: "target", header: "Target", slot: "line",
    cell: (o) => (
      <span className="inline-flex max-w-full flex-wrap items-center gap-1.5 @min-2xl:flex-nowrap @min-2xl:whitespace-nowrap">
        <span className="font-mono text-xs @max-2xl:[overflow-wrap:anywhere]">{o.target}</span>
        <EnvChip id={o.env} envs={envs} />
      </span>
    ),
  },
  ...(multi ? [{ key: "region", header: "Region", slot: "meta" as const, className: "whitespace-nowrap font-mono text-[13px] text-fg-2", cell: (o: AuditOperation) => { const r = auditRegion(o, envs, home); return r && <span title={regionLabel(r)}>{r}</span>; } }] : []),
  { key: "result", header: "Result", slot: "end", cell: (o) => <Result o={o} /> },
  {
    key: "reason", header: "Reason or detail", slot: "line",
    // One line on the desktop table, in the room the other columns leave (the full text on hover and in the details);
    // wraps on cards, where there is no hover.
    className: "text-fg-2 @max-2xl:text-[13.5px] @min-2xl:w-full @min-2xl:min-w-24 @min-2xl:max-w-0 @min-2xl:truncate",
    cell: (o) => {
      const text = (o.outcome === "error" ? (o.detail ?? o.reason) : (o.reason ?? o.detail)) ?? RESULT[o.outcome].hint;
      return text && <span title={[o.reason, o.detail].filter(Boolean).join(" · ") || text}>{text}</span>;
    },
  },
];

const TYPING_MS = 300; // the log is searched once typing pauses this long: every search reads the whole range

export default function AuditPage() {
  const envs = useEnvList().data;
  const regions = useRegions();
  const [env, setEnv] = useUrlState("env", "all"); // this page's own filter: "all", or an environment
  const [region, setRegion] = useUrlState("region", "all");
  const [q, setQ] = useUrlState("q", "");
  const [range, setRange, problem] = useTimeRange(last(30 * DAY_MIN));
  const [asked, setAsked] = useState(q.trim()); // what is searched for
  useEffect(() => {
    const t = setTimeout(() => setAsked(q.trim()), TYPING_MS);
    return () => clearTimeout(t);
  }, [q]);

  const params = new URLSearchParams();
  if (env !== "all") params.set("env", env);
  if (region !== "all") params.set("region", region);
  rangeToParams(params, range);
  const scope = params.toString();
  const filtered = env !== "all" || region !== "all" || !!asked;
  return (
    <Page width="wide">
      <PageHeader
        title="Audit log"
        description="Every change made through this console, with what was asked for and what came of it. An action is written down before AWS is called and refused if that fails, so one without a result means nobody knows whether it happened."
        actions={
          <>
            <SearchField value={q} onChange={setQ} label="Search the audit log" placeholder="Search…" className="w-full sm:w-56" />
            {regions.multi && (
              <SelectField value={region} onChange={setRegion} label="Region" options={[{ value: "all", label: "All regions" }, ...(regions.data?.regions ?? []).map((r) => ({ value: r, label: regionLabel(r) }))]} />
            )}
            <Segmented id="audit-env" value={env} onChange={setEnv} options={[{ value: "all", label: "All" }, ...(envs ?? []).map((e) => ({ value: e.id, label: e.label }))]} />
            <TimeRangePicker value={range} onChange={setRange} problem={problem} presets={[DAY_MIN, 7 * DAY_MIN, 14 * DAY_MIN, 30 * DAY_MIN]} />
          </>
        }
      />
      {/* A new list for another environment, region or range: only a search may keep the rows before it. */}
      <Log
        key={scope} scope={scope} q={asked} typing={q.trim() !== asked} envs={envs} range={range} onRange={setRange}
        onClear={filtered ? () => (setEnv("all"), setRegion("all"), setQ("")) : undefined}
      />
    </Page>
  );
}

// The actions of one environment, region and range. While another search is on its way the rows of the last one stay,
// dimmed; `onClear` is there when a filter is on.
function Log({ scope, q, typing, envs, range, onRange, onClear }: {
  scope: string; q: string; typing: boolean; envs?: EnvInfo[]; range: TimeRange; onRange(r: TimeRange): void; onClear?(): void;
}) {
  const regions = useRegions();
  const home = regions.data?.home;
  const zone = useZone();
  const [opened, setOpened] = useUrlState("op", "");
  const base = `/api/audit?${scope}${q ? `&q=${encodeURIComponent(q)}` : ""}`;
  const swr = useSWRInfinite<AuditLogPage>(
    (i, before: AuditLogPage | null) => (i === 0 ? base : before?.next ? `${base}&cursor=${encodeURIComponent(before.next)}` : null),
    trackedJson,
    { refreshInterval: 15_000, keepPreviousData: true },
  );
  const { data: pages, size, setSize, isValidating } = swr;
  const kept = !!pages && loadedAt(base) === undefined; // the last search's rows: this one hasn't answered yet
  const rows = useMemo(() => (kept && swr.error ? undefined : pages?.flatMap((p) => p.rows)), [pages, kept, swr.error]);
  const searching = !!rows && (typing || kept);
  const { next, earlier } = pages?.at(-1) ?? {};
  const { fresh } = useFresh(searching ? undefined : rows?.map((o) => o.id));
  const open = useCallback((id: string) => setOpened(id, { push: true }), [setOpened]);
  const cols = useMemo(() => columns(envs, regions.multi, home, open), [envs, regions.multi, home, open]);
  const lookBack = earlier !== undefined && (
    <Button size="sm" onClick={() => onRange({ kind: "between", from: earlier + 60_000 - MAX_RANGE_MS, to: earlier + 60_000 })}>Show older, from {asOf(earlier, undefined, zone)}</Button>
  );

  return (
    <>
      <div aria-busy={searching} className={cx("transition-opacity duration-200", searching && "opacity-60")}>
        <Loaded
          swr={{ data: rows, error: swr.error, mutate: async () => void (await swr.mutate()) }}
          url={base}
          source="audit log"
          title="Couldn't read the audit log"
          loading={<div className="space-y-px rounded-2xl border border-line bg-panel p-2 shadow-card">{Array.from({ length: 6 }, (_, i) => <Skeleton key={i} className="h-11" />)}</div>}
          empty={
            <div className="rounded-2xl border border-line bg-panel shadow-card">
              {searching ? <Empty title="Searching…" /> : (
                <Empty
                  title={`${onClear ? "Nothing matches" : "No actions"} · ${rangeLabel(range, zone === "utc").toLowerCase()}`}
                  hint={
                    <span className="flex flex-wrap justify-center gap-2">
                      {lookBack || (earlier === undefined && !onClear ? "Restarts, stops, rollbacks, variable changes and CI re-runs appear here." : null)}
                      {onClear && <Button size="sm" onClick={onClear}>Clear the filters</Button>}
                    </span>
                  }
                />
              )}
            </div>
          }
        >
          {(list) => (
            <>
              <div className="overflow-hidden rounded-2xl border border-line bg-panel shadow-card">
                {/* Tables over 100 rows render without motion. */}
                <DataTable label="Audit log" rows={list} rowKey={(o) => o.id} columns={cols} fresh={fresh} still={list.length > 100} />
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-3 text-[13px] text-fg-3" role="status">
                {searching ? <span>Searching…</span> : (
                  <>
                    <span>{list.length.toLocaleString("en")} action{list.length === 1 ? "" : "s"}, back to {asOf(list[list.length - 1].at, undefined, zone)}</span>
                    {next ? <Button size="sm" disabled={isValidating && !!pages && pages.length < size} onClick={() => void setSize(size + 1)}>Load older</Button> : lookBack}
                  </>
                )}
              </div>
            </>
          )}
        </Loaded>
      </div>
      <AnimatePresence>{opened && <Details key="op" id={opened} known={rows?.find((o) => o.id === opened)} envs={envs} onClose={() => setOpened("")} />}</AnimatePresence>
    </>
  );
}

// One action in full. A link can name one that isn't in the list: it is then asked for by its id.
function Details({ id, known, envs, onClose }: { id: string; known?: AuditOperation; envs?: EnvInfo[]; onClose(): void }) {
  const swr = useSWR<AuditLogPage>(known ? null : `/api/audit?q=${encodeURIComponent(id)}&limit=5`, trackedJson);
  const o = known ?? swr.data?.rows.find((r) => r.id === id);
  return (
    <Sheet onClose={onClose} aria-label="Audit entry" className="flex h-full w-full flex-col overflow-hidden border-line bg-panel shadow-float sm:w-[min(560px,96vw)] sm:rounded-l-2xl sm:border-l">
      <header className="flex items-center gap-3 border-b border-line px-4 pb-3 pt-[max(1rem,env(safe-area-inset-top))] sm:px-6">
        <h2 className="min-w-0 flex-1 text-[18px] leading-tight [overflow-wrap:anywhere]">{o ? `${o.action}${o.target ? ` · ${o.target}` : ""}` : "Audit entry"}</h2>
        <IconButton label="Close (Esc)" onClick={onClose}><X className="size-4" /></IconButton>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4 sm:p-6">
        {o ? <Entry o={o} envs={envs} /> : <Loaded swr={swr} source="audit log" title="Couldn't read this entry" isEmpty={() => true} empty={<Empty title="No such entry" hint="The link may be from another console." />}>{() => null}</Loaded>}
      </div>
    </Sheet>
  );
}

function Entry({ o, envs }: { o: AuditOperation; envs?: EnvInfo[] }) {
  const changed = paramLines(o.params);
  const facts: [string, React.ReactNode][] = [
    ["Result", <Result key="r" o={o} />],
    ["Who", o.user],
    ["When", <Time key="t" at={o.at} exact />],
    ...(o.endedAt ? [["Took", duration(o.endedAt - o.at)] as [string, React.ReactNode]] : []),
    ...(o.env ? [["Environment", <EnvChip key="e" id={o.env} envs={envs} />] as [string, React.ReactNode]] : []),
    ...(o.region ? [["Region", regionLabel(o.region)] as [string, React.ReactNode]] : []),
    ...(o.reason ? [["Reason", o.reason] as [string, React.ReactNode]] : []),
    ...(o.detail ? [["Detail", o.detail] as [string, React.ReactNode]] : []),
    ...(o.verifyDetail ? [["Afterwards", o.verifyDetail] as [string, React.ReactNode]] : []),
    ...(o.operationId ? [["Operation", <span key="o" className="inline-flex items-center gap-1 font-mono text-[12.5px]">{o.operationId}<CopyButton text={o.operationId} label="Copy" /></span>] as [string, React.ReactNode]] : []),
  ];
  const list = (rows: [string, React.ReactNode][]) => (
    <dl className="grid grid-cols-[7.5rem_minmax(0,1fr)] gap-x-3 gap-y-2 text-[14px]">
      {rows.map(([k, v]) => (
        <div key={k} className="contents"><dt className="text-fg-3">{k}</dt><dd className="[overflow-wrap:anywhere]">{v}</dd></div>
      ))}
    </dl>
  );
  return (
    <div className="space-y-6">
      {RESULT[o.outcome].hint && <p className="rounded-lg border border-degraded/25 bg-degraded/8 px-3 py-2 text-[13.5px] text-degraded">{RESULT[o.outcome].hint}</p>}
      {list(facts)}
      {changed.length > 0 && <section><SectionTitle className="mb-2">What was asked for</SectionTitle>{list(changed)}</section>}
      <section>
        <SectionTitle className="mb-2">As written in the log</SectionTitle>
        <ol className="space-y-2">
          {o.entries.map((e, i) => (
            <li key={i}><pre className="overflow-x-auto rounded-lg border border-line bg-panel-2 p-3 font-mono text-[12px] text-fg-2">{JSON.stringify({ ...e, at: new Date(e.at).toISOString() }, null, 2)}</pre></li>
          ))}
        </ol>
      </section>
    </div>
  );
}
