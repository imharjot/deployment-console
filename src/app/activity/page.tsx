"use client";
// What changed, for the person asking "what happened just before it broke?": deployments, problems and console actions by
// default, everything else one click away. What is shown is in the URL.
import { AnimatePresence } from "motion/react";
import { Activity, Boxes, ChevronDown, ExternalLink, GitBranch, Hand, Rocket, TriangleAlert } from "lucide-react";
import Link from "next/link";
import { useMemo, useState } from "react";
import useSWR from "swr";
import { Loaded } from "@/components/loaded";
import { Row, useFresh } from "@/components/motion";
import { TimeRangePicker, useTimeRange } from "@/components/time-range";
import { Button, Chip, Empty, Segmented, Skeleton, Time, cx } from "@/components/ui";
import { trackedJson, useEnv, useEnvInUrl } from "@/lib/client/env";
import { useZone, type Zone } from "@/lib/client/clock-zone";
import { asOf, clock, dayKey, dayLabel } from "@/lib/client/format";
import { useUrlState } from "@/lib/client/url-state";
import { eventText, isProblem } from "@/lib/deployments";
import { last, rangeLabel, rangeToParams, widenRange } from "@/lib/timerange";
import type { ActivityFeed, ActivityItem } from "@/lib/types";
import { SearchField, SelectField } from "../_components/fields";
import { BELOW_HEADER, Page, PageHeader, TAP } from "../_components/page-frame";

const ICON = { deploy: Rocket, problem: TriangleAlert, action: Hand, ci: GitBranch, ecs: Boxes } as const;
const TONE = { ok: "var(--up)", bad: "var(--down)", warn: "var(--degraded)", info: "var(--deploying)" } as const;

type View = "changes" | ActivityItem["kind"];
const VIEWS: { value: View; label: string; nothing: string }[] = [
  { value: "changes", label: "What changed", nothing: "Nothing changed" },
  { value: "deploy", label: "Deployments", nothing: "No deployments" },
  { value: "problem", label: "Problems", nothing: "No problems reported by ECS" },
  { value: "action", label: "Actions", nothing: "No actions from this console" },
  { value: "ci", label: "CI", nothing: "No CI runs" },
  { value: "ecs", label: "All ECS events", nothing: "No ECS events" },
];
const CHANGES = new Set<ActivityItem["kind"]>(["deploy", "problem", "action"]);
const PRESETS = [60, 360, 1440, 3 * 1440, 7 * 1440, 14 * 1440, 30 * 1440];

export default function ActivityPage() {
  const { env } = useEnv();
  useEnvInUrl();
  const [asked, setView] = useUrlState("kind", "changes");
  const view = VIEWS.find((v) => v.value === asked) ?? VIEWS[0];
  const [svc, setSvc] = useUrlState("service", "all");
  const [q, setQ] = useUrlState("q", "");
  const [range, setRange, problem] = useTimeRange(last(7 * 1440));
  const zone = useZone();

  const params = new URLSearchParams({ env });
  rangeToParams(params, range);
  if (view.value === "ecs") params.set("events", "all");
  const url = env ? `/api/activity?${params}` : null;
  // Nothing is kept from another environment or range: a skeleton for a moment is better than the wrong rows.
  const swr = useSWR<ActivityFeed>(url, trackedJson, { refreshInterval: 15_000 });
  const { data } = swr;
  const { fresh } = useFresh(data?.items.map((i) => i.id));
  const services = useMemo(() => [...new Set([...(data?.items ?? []).flatMap((i) => (i.service ? [i.service] : [])), ...(svc === "all" ? [] : [svc])])].sort(), [data, svc]);
  const items = useMemo(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    return (data?.items ?? []).filter((i) => {
      if (view.value === "changes" ? !CHANGES.has(i.kind) : i.kind !== view.value) return false;
      if (svc !== "all" && i.service !== svc) return false;
      const text = words.length ? `${i.title} ${i.detail ?? ""} ${i.user ?? ""} ${i.service ?? ""}`.toLowerCase() : "";
      return words.every((w) => text.includes(w));
    });
  }, [data, view, svc, q]);
  const days = useMemo(() => {
    const m = new Map<string, ActivityItem[]>();
    for (const i of items) m.set(dayKey(i.at, zone), [...(m.get(dayKey(i.at, zone)) ?? []), i]);
    return [...m.entries()];
  }, [items, zone]);
  const wider = widenRange(range);
  const filtered = svc !== "all" || !!q;

  return (
    <Page>
      <PageHeader
        title="Activity"
        description="Deployments and rollbacks, problems ECS reported, and what people did from this console, newest first. Open a deployment to see everything ECS said about it."
        actions={
          <>
            <SearchField value={q} onChange={setQ} label="Filter activity" className="min-w-40 flex-1 sm:w-48 sm:flex-none" />
            <SelectField value={svc} onChange={setSvc} label="Service" className="max-w-[45%] sm:max-w-none" options={[{ value: "all", label: "All services" }, ...services.map((s) => ({ value: s, label: s }))]} />
            <TimeRangePicker value={range} onChange={setRange} problem={problem} presets={PRESETS} />
          </>
        }
      />
      <Segmented<View> id="act-kind" value={view.value} onChange={setView} options={VIEWS.filter((v) => v.value !== "ci" || view.value === "ci" || !data?.hint)} />
      <Loaded
        swr={swr}
        url={url}
        source="activity"
        freshness={data?.freshness}
        title="Couldn't load activity"
        loading={<div className="space-y-2">{Array.from({ length: 8 }, (_, i) => <Skeleton key={i} className="h-14" />)}</div>}
        isEmpty={() => !items.length}
        empty={
          <>
            <Empty
              icon={<Activity className="size-5" />}
              title={filtered ? "Nothing matches" : `${view.nothing} · ${rangeLabel(range, zone === "utc").toLowerCase()}`}
              hint={
                <span className="flex flex-wrap justify-center gap-2">
                  {filtered && <Button size="sm" onClick={() => (setSvc("all"), setQ(""))}>Clear the filter</Button>}
                  {wider && <Button size="sm" onClick={() => setRange(wider)}>Look further back</Button>}
                </span>
              }
            />
            {data && <Coverage feed={data} view={view.value} zone={zone} />}
          </>
        }
      >
        {(feed) => (
          <div className="space-y-5">
            {days.map(([day, list]) => (
              <section key={day}>
                <h2 className={cx("eyebrow sticky z-10 -mx-2 bg-[color-mix(in_srgb,var(--bg)_85%,transparent)] px-2 py-2 backdrop-blur", BELOW_HEADER)}>{dayLabel(list[0].at, undefined, zone)}</h2>
                <ol className="relative ml-3 border-l border-line">
                  <AnimatePresence initial={false}>
                    {list.map((i) => (
                      <Row key={i.id} fresh={fresh.has(i.id)} still={items.length > 100} className="relative ml-5 rounded-lg py-2 pl-1">
                        <Item i={i} zone={zone} />
                      </Row>
                    ))}
                  </AnimatePresence>
                </ol>
              </section>
            ))}
            <Coverage feed={feed} view={view.value} zone={zone} />
          </div>
        )}
      </Loaded>
    </Page>
  );
}

// One row; ECS's own events, when it has any, open under it.
function Item({ i, zone }: { i: ActivityItem; zone: Zone }) {
  const [open, setOpen] = useState(false);
  const Icon = ICON[i.kind];
  const events = i.events ?? [];
  return (
    <>
      <span className="absolute -left-[33px] top-3 grid size-6 place-items-center rounded-full border border-line bg-panel" style={{ color: TONE[i.tone] }}>
        <Icon className="size-3.5" aria-hidden />
      </span>
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span className={cx("text-[14px] font-medium [overflow-wrap:anywhere]", i.tone === "bad" && "text-down")}>{i.title}</span>
        {i.service && <Chip>{i.service}</Chip>}
        <Time at={i.at} className="text-[12px] text-fg-3" />
        {i.user && <span className="text-[12px] text-fg-3">by {i.user}</span>}
        {i.url && (
          <a href={i.url} target="_blank" rel="noreferrer" className={cx("inline-flex items-center gap-0.5 text-[12px] text-accent hover:underline", TAP)}>
            GitHub run <ExternalLink className="size-3" aria-hidden />
          </a>
        )}
        {i.kind === "action" && (
          <Link href={`/audit?${new URLSearchParams({ op: i.id.replace(/^action:/, "") })}`} className={cx("text-[12px] text-fg-3 hover:text-fg hover:underline", TAP)}>
            Audit entry
          </Link>
        )}
        {events.length > 0 && (
          <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} className={cx("inline-flex items-center gap-0.5 text-[12px] text-fg-3 hover:text-fg", TAP)}>
            {events.length} ECS event{events.length === 1 ? "" : "s"} <ChevronDown className={cx("size-3 transition-transform duration-200", open && "rotate-180")} aria-hidden />
          </button>
        )}
      </div>
      {i.detail && <div className="mt-0.5 text-[13.5px] text-fg-2 [overflow-wrap:anywhere]">{i.detail}</div>}
      {open && (
        <ol className="mt-2 space-y-1 rounded-lg border border-line bg-panel-2/60 px-3 py-2 text-[12.5px]">
          {events.map((e) => (
            <li key={e.id} className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3">
              <span className="font-mono tabular-nums text-fg-3">{clock(e.at, zone).slice(0, 8)}</span>
              <span className={cx("[overflow-wrap:anywhere]", isProblem(e.message) ? "text-down" : "text-fg-2")}>{eventText(e.message)}</span>
            </li>
          ))}
        </ol>
      )}
    </>
  );
}

// Where the list stops being the whole story: how far back ECS's history is known, and what isn't connected.
function Coverage({ feed, view, zone }: { feed: ActivityFeed; view: View; zone: Zone }) {
  const short = view === "action" || view === "ci" ? [] : [...feed.history].sort((a, b) => b.since - a.since);
  const lines = [
    ...(feed.omitted ? [`${feed.omitted.toLocaleString("en")} older entries in this range aren't shown: pick a shorter range.`] : []),
    ...(short.length ? [`ECS history starts ${short.map((h) => `${asOf(h.since, undefined, zone)} for ${h.service}`).join(", ")}. ECS keeps only a service's last 100 events; the console keeps them for 180 days from when it first sees them.`] : []),
    ...(feed.hint && view !== "problem" && view !== "action" ? [feed.hint] : []),
  ];
  return lines.length ? <div className="mt-4 space-y-1 text-[12.5px] leading-relaxed text-fg-3">{lines.map((l) => <p key={l}>{l}</p>)}</div> : null;
}
