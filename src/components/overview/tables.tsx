"use client";
// The Overview's first view: every service of an environment on one line each, what is wrong first, with the numbers
// someone on call compares; then hosts, databases, caches and the load balancer. The rules are in src/lib/overview-table.ts.
import { Play, Power, RotateCcw, ScrollText } from "lucide-react";
import Link from "next/link";
import { useMemo, type ReactNode } from "react";
import useSWR from "swr";
import { DataTable, type Column } from "@/app/_components/data-table";
import { SectionTitle } from "@/app/_components/page-frame";
import { fmtNumber, withUnit } from "@/lib/chart-scale";
import { trackedJson } from "@/lib/client/env";
import { capacityText, opsOf, verificationText } from "@/lib/client/format";
import { isStale } from "@/lib/freshness";
import { metricsHref } from "@/lib/metric-links";
import { byAttention, factsOf, infraOrder, mainAction, needsLook, percentOf, versionOf } from "@/lib/overview-table";
import type { ActionSpec, EnvOverview, OverviewRequests, ResourceRequests, ResourceView } from "@/lib/types";
import { useBoxAction, useServiceAction } from "../confirm";
import { SignalText } from "../issues";
import { StateBadge, UptimeBars, stateStyle } from "../state";
import { Button, Chip, Skeleton, TimeAgo, cx, useClockAt } from "../ui";
import { preloadPanel } from "./card";

const icon = { className: "size-3.5", strokeWidth: 1.75, "aria-hidden": true };
const ICON: Partial<Record<ActionSpec["name"], ReactNode>> = { restart: <RotateCcw {...icon} />, start: <Play {...icon} />, boxStart: <Power {...icon} />, boxStop: <Power {...icon} /> };
// Icons beside each other in a table row; with their words on a card, where there is room.
const WORD = "@min-2xl:sr-only";
const LOGS = "press inline-flex h-7 items-center justify-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-fg-2 hover:bg-panel-3 hover:text-fg @min-2xl:px-1.5 pointer-coarse:h-9 pointer-coarse:px-3";

export function OverviewTables({ o, onOpen }: { o: EnvOverview; onOpen(key: string): void }) {
  const url = `/api/overview/requests?env=${encodeURIComponent(o.env)}`;
  // Asked for every minute; the server reads AWS every five, once for everyone.
  const requests = useSWR<OverviewRequests>(url, trackedJson, { refreshInterval: 60_000 });
  const r = requests.data;
  const services = useMemo(() => byAttention(o.services), [o.services]);
  const infra = useMemo(() => infraOrder(o.infra), [o.infra]);
  const cols = useMemo(() => serviceColumns(r, !!requests.error, onOpen), [r, requests.error, onOpen]);
  const infraCols = useMemo(() => infraColumns(r, onOpen), [r, onOpen]);
  return (
    <div className="space-y-5">
      <section aria-label="Services">
        <Box>
          {services.length ? <DataTable dense label="Services" rows={services} rowKey={(s) => s.key} columns={cols} /> : <p className="px-3 py-6 text-center text-[13.5px] text-fg-3">No services in this environment.</p>}
        </Box>
        <RequestsNote env={o.env} r={r} error={requests.error as Error | undefined} retry={() => void requests.mutate()} />
      </section>
      {infra.length > 0 && (
        <section className="space-y-2">
          <SectionTitle>Hosts and data</SectionTitle>
          <Box><DataTable dense label="Hosts, databases, caches and load balancer" rows={infra} rowKey={(s) => s.key} columns={infraCols} /></Box>
        </section>
      )}
    </div>
  );
}

const Box = ({ children }: { children: ReactNode }) => <div className="overflow-hidden rounded-2xl border border-line bg-panel shadow-card">{children}</div>;

// Which hour the numbers are of and who counted, and the errors no service's row can have; or why there are none.
function RequestsNote({ env, r, error, retry }: { env: string; r?: OverviewRequests; error?: Error; retry(): void }) {
  const due = r?.freshness.observedAt !== undefined ? r.freshness.observedAt + r.freshness.staleAfterMs + 1 : undefined;
  const now = useClockAt((n) => (due && n < due ? due : undefined));
  if (error || (r && r.freshness.error))
    return (
      <p role="status" className="mt-2 flex flex-wrap items-center gap-2 px-1 text-[12.5px] text-degraded">
        <span className="min-w-0 [overflow-wrap:anywhere]">Requests, 5xx and p99 couldn&apos;t be read{r && !r.freshness.error && <>, these are from <TimeAgo at={r.freshness.observedAt} /></>}: {error?.message ?? r?.freshness.error}</span>
        <Button size="sm" onClick={retry}>Retry</Button>
      </p>
    );
  if (!r) return null;
  if (r.source === "none") return <p className="mt-2 px-1 text-[12.5px] text-fg-3">Requests aren&apos;t measured here: {r.note}.</p>;
  const lb = r.resources["loadbalancer:alb"];
  const own = lb?.elb5xx ?? 0;
  return (
    <div className="mt-2 space-y-1 px-1 text-[12.5px] text-fg-3">
      {own > 0 && (
        // As loud as the load balancer's own part of the 5xx deserves, by the marks of a row.
        <p className={errTone(((lb.errPct ?? 0) * own) / lb.errors)}>
          {own.toLocaleString("en-US")} more 5xx came from the load balancer itself (502: a service crashed or hung up, 503: no healthy task, 504: too slow).
          AWS doesn&apos;t count them by service, so no service&apos;s row has them.
        </p>
      )}
      <p className={cx(now && isStale(r.freshness, now) && "text-degraded")}>
        Requests, 5xx and p99 are of one hour, up to <TimeAgo at={r.window.end} />, from {r.source === "alb" ? "the load balancer" : "the proxy's access log"}{r.latencyOf === "worst-bucket" && "; p99 is the slowest minute's"}.{" "}
        <Link href={metricsHref(env, undefined, { kind: "between", from: r.window.start, to: r.window.end })} className="text-accent hover:underline">Metrics of that hour</Link>
      </p>
    </div>
  );
}

// ---------- cells ----------

function Name({ r, onOpen, children }: { r: ResourceView; onOpen(key: string): void; children?: ReactNode }) {
  return (
    <div className="min-w-0 @min-2xl:min-w-[8rem]">
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
        <button type="button" onClick={() => onOpen(r.key)} onPointerEnter={preloadPanel} onFocus={preloadPanel} className="min-w-0 text-left font-medium [overflow-wrap:anywhere] hover:underline pointer-coarse:min-h-10">
          {r.name}
        </button>
        {/* A service's ECS name gives way to the numbers; two databases of one engine differ only in theirs. */}
        {r.subtitle !== r.name && <span className={cx("min-w-0 font-mono text-[12px] text-fg-3 [overflow-wrap:anywhere]", r.kind === "service" && "@max-5xl:hidden")}>{r.subtitle}</span>}
      </div>
      {children}
    </div>
  );
}

// Under the name, only when there is something to say: what is wrong, too few tasks, a change that isn't settled.
function Why({ r }: { r: ResourceView }) {
  const op = opsOf(r).find((x) => x.verification === "accepted" || x.verification === "failed");
  const short = r.state === "UNKNOWN" ? undefined : capacityText(r.capacity);
  const reasons = r.state === "UP" ? [] : r.reasons.slice(0, 2);
  if (!reasons.length && !r.signals?.length && !op && !short) return null;
  return (
    <div style={stateStyle(r.state)} className="space-y-0.5 pb-0.5 text-[12.5px] leading-snug [overflow-wrap:anywhere]">
      {reasons.length > 0 && <p className={needsLook(r) ? "text-[var(--dot)]" : "text-fg-3"}>{reasons.join(" · ")}</p>}
      {r.signals?.map((s) => <p key={s.text} className="text-degraded"><SignalText s={s} /></p>)}
      {(short || op) && (
        <p className="flex flex-wrap gap-1.5">
          {short && <Chip tone="warn">{short}</Chip>}
          {op && <Chip tone={verificationText(op).tone}>{verificationText(op).text}</Chip>}
        </p>
      )}
    </div>
  );
}

function RowActions({ r }: { r: ResourceView }) {
  const act = useServiceAction();
  const power = useBoxAction();
  const a = mainAction(r);
  const run = () => {
    if (!a) return;
    if (a.name === "boxStart" || a.name === "boxStop") return power(r, a.name === "boxStart" ? "start" : "stop", a.warning);
    if (a.name !== "switch") act(r.env, r.id, r.name, a.name, undefined, { warnings: a.warning ? [a.warning] : [] });
  };
  const logs = r.kind === "service" && r.tabs.includes("logs");
  if (!logs && !a) return null;
  return (
    <span className="inline-flex items-center justify-end gap-0.5">
      {logs && (
        <Link href={`/logs?env=${encodeURIComponent(r.env)}&service=${encodeURIComponent(r.id)}`} title={`Logs of ${r.name}`} className={LOGS}>
          <ScrollText {...icon} /> <span className={WORD}>Logs<span className="sr-only"> of {r.name}</span></span>
        </Link>
      )}
      {a && (
        <Button size="sm" variant="ghost" className="@min-2xl:!px-1.5" disabled={!a.enabled} tip={a.enabled ? (a.warning ?? `${a.label} ${r.name}`) : a.why} onClick={run}>
          {ICON[a.name]} <span className={WORD}>{a.label}<span className="sr-only"> {r.name}</span></span>
        </Button>
      )}
    </span>
  );
}

// Two decimals: a few errors in 100,000 requests are not 0 %, and more digits say nothing at a glance.
const share = (v: number) => (v > 0 && v < 0.01 ? "<0.01%" : `${fmtNumber(Number(v.toFixed(2)))}%`);
// The same marks as on the Metrics page.
const errTone = (pct: number) => (pct >= 1 ? "font-medium text-down" : pct > 0.1 ? "text-degraded" : undefined);
function Errors({ q, by }: { q: ResourceRequests; by?: string }) {
  if (q.errPct === null) return null;
  return <span title={`${q.errors.toLocaleString("en-US")} in the hour${by ? `, ${by}` : ""}`} className={errTone(q.errPct)}>{share(q.errPct)}</span>;
}
const perMinute = (v: number | null) => (v === null ? null : v > 0 && v < 0.1 ? "<0.1" : fmtNumber(v));

// What runs and since when. The commit's title is in the tooltip and one press away, in the service's revisions; a card has
// room for it. The age stands here only while the Deployed column is hidden.
function Version({ s }: { s: ResourceView }) {
  const v = versionOf(s);
  if (!v) return null;
  const about = [s.commit?.title, v.rev && `revision ${v.rev}`].filter(Boolean).join(" · ");
  return (
    <>
      {s.tabs.includes("revisions") ? (
        <Link
          href={`/?env=${encodeURIComponent(s.env)}&r=${encodeURIComponent(s.key)}&tab=revisions`} scroll={false} title={about}
          onPointerEnter={preloadPanel} onFocus={preloadPanel}
          className="font-mono text-[13px] hover:underline pointer-coarse:-my-3 pointer-coarse:inline-block pointer-coarse:py-3"
        >
          {v.text}<span className="sr-only">, revisions of {s.name}</span>
        </Link>
      ) : (
        <span title={about} className="font-mono text-[13px]">{v.text}</span>
      )}
      {!!s.behindBy && <span className="ml-1.5 text-[12px] text-degraded">{s.behindBy} behind</span>}
      {s.commit?.title && <span className="ml-1.5 [overflow-wrap:anywhere] @min-2xl:hidden">{s.commit.title}</span>}
      {s.deployedAt && <span className="hidden text-[12px] leading-tight text-fg-3 @min-2xl:@max-5xl:block"><span className="sr-only">deployed </span><TimeAgo at={s.deployedAt} /></span>}
    </>
  );
}

const number = "whitespace-nowrap text-[13px] tabular-nums @min-2xl:font-mono";

const UPTIME: Column<ResourceView> = {
  key: "uptime", header: "Uptime 2 h", label: "Uptime 2 h", slot: "meta", className: "whitespace-nowrap", wide: true,
  cell: (s) => s.uptime && <UptimeBars u={s.uptime} bare className="inline-block w-20 align-middle" />,
};

function serviceColumns(r: OverviewRequests | undefined, failed: boolean, onOpen: (key: string) => void): Column<ResourceView>[] {
  const waiting = !r && !failed;
  const requests = (key: string, header: string, cell: (q: ResourceRequests) => ReactNode): Column<ResourceView> => ({
    key, header, label: header, slot: "meta", align: "right", className: number,
    cell: (s) => {
      const q = r?.resources[s.key];
      return waiting ? <span className="text-fg-3">…</span> : q && cell(q);
    },
  });
  return [
    { key: "state", header: "State", slot: "end", cell: (s) => <StateBadge state={s.state} /> },
    { key: "name", header: "Service", slot: "title", className: "@min-2xl:w-full", cell: (s) => <Name r={s} onOpen={onOpen}><Why r={s} /></Name> },
    { key: "tasks", header: "Tasks", label: "Tasks", slot: "meta", align: "right", className: number, cell: (s) => s.capacity && `${s.capacity.running}/${s.capacity.desired}` },
    ...(r?.source === "none" ? [] : [
      requests("rate", "Req/min", (q) => perMinute(q.perMin)),
      requests("errors", "5xx", (q) => <Errors q={q} by={r?.source === "alb" ? "answered by the service itself" : undefined} />),
      requests("p99", "p99", (q) => (q.p99 === null ? null : withUnit(q.p99, "ms"))),
    ]),
    {
      key: "load", header: "CPU / mem", label: "CPU / mem", slot: "meta", align: "right", className: number,
      cell: (s) => {
        const cpu = percentOf(s, "CPU"), memory = percentOf(s, "Memory");
        return (cpu || memory) && <span title={s.trends?.map((t) => `${t.label} ${t.value}`).join(" · ")}>{cpu?.replace("%", "") ?? "—"} / {memory ?? "—"}</span>;
      },
    },
    { key: "version", header: "Version", label: "Version", slot: "meta", className: "@min-2xl:whitespace-nowrap", cell: (s) => versionOf(s) && <Version s={s} /> },
    { key: "deployed", header: "Deployed", label: "Deployed", slot: "meta", className: "whitespace-nowrap text-[13px] text-fg-2", wide: true, cell: (s) => s.deployedAt && <TimeAgo at={s.deployedAt} /> },
    UPTIME,
    { key: "actions", header: <span className="sr-only">Actions</span>, slot: "actions", className: "whitespace-nowrap @min-2xl:text-right", cell: (s) => <RowActions r={s} /> },
  ];
}

function infraColumns(r: OverviewRequests | undefined, onOpen: (key: string) => void): Column<ResourceView>[] {
  return [
    { key: "state", header: "State", slot: "end", cell: (s) => <StateBadge state={s.state} /> },
    { key: "name", header: "Resource", slot: "title", className: "@min-2xl:w-2/5", cell: (s) => <Name r={s} onOpen={onOpen}><Why r={s} /></Name> },
    { key: "what", header: "Details", slot: "meta", className: "text-[13px] text-fg-2", cell: (s) => factsOf(s, r?.source !== "none") },
    {
      key: "load", header: "Load", slot: "meta", className: "text-[13px] tabular-nums text-fg-2",
      cell: (s) => {
        const q = r?.resources[s.key];
        if (q) return <>{perMinute(q.perMin) ?? "—"} req/min · 5xx {q.errPct === null ? "—" : <Errors q={q} />} · <span className="whitespace-nowrap">p99 {q.p99 === null ? "—" : withUnit(q.p99, "ms")}</span></>;
        return s.trends?.map((t) => `${t.label} ${t.value}`).join(" · ");
      },
    },
    UPTIME,
    { key: "actions", header: <span className="sr-only">Actions</span>, slot: "actions", className: "whitespace-nowrap @min-2xl:text-right", cell: (s) => <RowActions r={s} /> },
  ];
}

export function TablesSkeleton() {
  return (
    <div className="space-y-px overflow-hidden rounded-2xl border border-line bg-panel p-2 shadow-card">
      {Array.from({ length: 8 }, (_, i) => <Skeleton key={i} className="h-10" />)}
    </div>
  );
}
