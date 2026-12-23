"use client";
// One block per open issue, whatever its environment: what is wrong and since when, its last deployments, why its
// task stopped, its newest error lines, and what to do about it. The incident view and the Issues widget draw the same
// blocks. Each source fails on its own: a row that couldn't be read says so, the rest of the block stays.
import { ArrowLeftRight, LineChart, RotateCcw, ScrollText } from "lucide-react";
import Link from "next/link";
import { useState, type ReactNode } from "react";
import { useServiceAction } from "@/components/confirm";
import { IssueBadge, sinceWords } from "@/components/issues";
import { Button, Chip, Time, cx } from "@/components/ui";
import { useZone } from "@/lib/client/clock-zone";
import { asOf } from "@/lib/client/format";
import { logsHref } from "@/lib/dashboards";
import { deployDays, deploymentsAround, errorWindow, issueId, momentWindow, readsLogs, serviceOf, stoppedTask } from "@/lib/incident";
import { metricsHref } from "@/lib/metric-links";
import type { ActivityFeed, ActivityItem, EnvOverview, Issue } from "@/lib/types";
import { useApi } from "./data";
import { LogLines, matchText, missingFrom, useLogLines } from "./log-lines";

const ERRORS = "level:error";
const LINES = 5; // 99 px of them
const LINK = cx(
  "press inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded-lg border border-line bg-panel px-2.5 text-xs font-medium text-fg shadow-card",
  "hover:border-line-strong hover:bg-panel-2 pointer-coarse:h-9 pointer-coarse:px-3",
); // a small Button that is a link
const panelHref = (i: Issue, tab?: string) =>
  `/?${new URLSearchParams({ env: i.env, ...(i.kind === "env" ? { view: "overview" } : { r: i.key }), ...(tab ? { tab } : {}) })}`;

export function IssueBlocks({ issues }: { issues: Issue[] }) {
  const read = readsLogs(issues);
  return (
    <ul className="space-y-3">
      {issues.map((i) => <li key={issueId(i)}><IssueBlock i={i} readLogs={read.has(issueId(i))} /></li>)}
    </ul>
  );
}

function IssueBlock({ i, readLogs }: { i: Issue; readLogs: boolean }) {
  const service = serviceOf(i);
  const [first, ...others] = i.reasons;
  const began = i.since ?? i.seenSince;
  return (
    <article aria-label={`${i.name}, ${i.envLabel}`} className="min-w-0 rounded-2xl border border-line bg-panel p-4 shadow-card">
      <header className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
        <IssueBadge issue={i} />
        <Link href={i.href ?? panelHref(i)} className="min-w-0 truncate text-[15px] font-medium hover:underline">{i.name}</Link>
        <Chip tone={i.protected ? "warn" : "muted"} className="flex-none">{i.envLabel}</Chip>
        <span className="ml-auto flex-none text-[12.5px] text-fg-3">
          {began ? <>{sinceWords(i)} <Time at={began} /></> : "start unknown"}
        </span>
      </header>
      <p className="mt-2 text-[14px] leading-snug text-fg [overflow-wrap:anywhere]">{first ?? "No reason given."}</p>
      {others.map((r) => <p key={r} className="mt-0.5 text-[13px] leading-snug text-fg-2 [overflow-wrap:anywhere]">{r}</p>)}
      {service ? <ServiceDetails i={i} service={service} readLogs={readLogs} /> : i.env && i.kind !== "env" && i.kind !== "alarm" && (
        <div className="mt-3 flex flex-wrap gap-2"><MetricsLink i={i} /></div>
      )}
    </article>
  );
}

const moment = (failed?: ActivityItem) => (failed ? "of the failed rollout" : "at that time");

function MetricsLink({ i, failed }: { i: Issue; failed?: ActivityItem }) {
  const [now] = useState(() => Date.now());
  const { from, to } = momentWindow(i, now, failed);
  return (
    <Link href={metricsHref(i.env, i.key, { kind: "between", from, to })} className={LINK}>
      <LineChart className="size-3.5" aria-hidden /> Metrics {moment(failed)}
    </Link>
  );
}

function Fact({ label, children, bad }: { label: string; children: ReactNode; bad?: boolean }) {
  return (
    <>
      <dt className="text-fg-3">{label}</dt>
      <dd className={cx("min-w-0 text-fg-2 [overflow-wrap:anywhere] max-sm:mb-1.5", bad && "text-down")}>{children}</dd>
    </>
  );
}

function DeploymentFact({ label, d, none }: { label: string; d?: ActivityItem; none: ReactNode }) {
  return (
    <Fact label={label} bad={d?.tone === "bad"}>
      {d ? <>{d.title}{d.detail ? `, ${d.detail}` : ""}, <Time at={d.at} /></> : none}
    </Fact>
  );
}

const unread = (e: unknown) => `Couldn't be read: ${(e as Error).message}`;

function ServiceDetails({ i, service, readLogs }: { i: Issue; service: string; readLogs: boolean }) {
  const zone = useZone();
  const act = useServiceAction();
  const [openedAt] = useState(() => Date.now()); // a link's window must not move under the pointer
  const env = encodeURIComponent(i.env);
  const overview = useApi<EnvOverview>(`/api/overview?env=${env}`, 15_000);
  const feed = useApi<ActivityFeed>(`/api/activity?env=${env}&range=${deployDays(i, openedAt)}d`, 60_000);
  const view = overview.data?.services.find((s) => s.key === i.key);
  const task = stoppedTask(view);
  const { last, before, failed } = deploymentsAround(feed.data?.items ?? [], i, openedAt);
  const known = feed.data?.history.find((h) => h.service === i.name)?.since;
  // No deployment is only claimed for what was read: an answer that is too long leaves its oldest entries out.
  const none = feed.data ? (
    <>
      None known since <Time at={feed.data.omitted ? feed.data.items.at(-1)?.at : feed.data.from} />
      {known ? `; ECS history starts ${asOf(known, undefined, zone)}` : ""}.
    </>
  ) : feed.error ? unread(feed.error) : "Loading…";
  const restart = view?.actions.find((a) => a.name === "restart");
  return (
    <>
      <dl className="mt-3 grid gap-x-4 gap-y-1.5 text-[13px] leading-snug sm:grid-cols-[8.5rem_minmax(0,1fr)]">
        <DeploymentFact label="Last deployment" d={last} none={none} />
        {last && last !== before && <DeploymentFact label="Last before it began" d={before} none={none} />}
        {task ? (
          <Fact label="Stopped task" bad>
            {task.value}{task.at ? <>, <Time at={task.at} /></> : null}
            {task.href && <> · <Link href={task.href} className="text-accent hover:underline">its logs</Link></>}
          </Fact>
        ) : (
          <Fact label="Stopped task">
            {view ? "None that failed is listed. ECS forgets a stopped task after about an hour."
              : overview.error ? unread(overview.error) : "Loading…"}
          </Fact>
        )}
      </dl>
      <ErrorLines i={i} failed={failed} service={service} auto={readLogs} ready={!!(feed.data || feed.error)} />
      <div className="mt-3 flex flex-wrap gap-2">
        <Link href={logsHref({ env: i.env, services: [service], query: "", window: momentWindow(i, openedAt, failed) })} className={LINK}>
          <ScrollText className="size-3.5" aria-hidden /> Logs {moment(failed)}
        </Link>
        <MetricsLink i={i} failed={failed} />
        <Link href={panelHref(i, "revisions")} className={LINK}><ArrowLeftRight className="size-3.5" aria-hidden /> Compare or switch revision</Link>
        <Button
          size="sm"
          disabled={!restart?.enabled}
          tip={
            restart ? (restart.enabled ? restart.warning : restart.why)
              : overview.data ? "The overview doesn't offer it for this service." : "Checking what you may do…"
          }
          onClick={() => act(i.env, service, i.name, "restart", undefined, { warnings: restart?.warning ? [restart.warning] : [] })}
        >
          <RotateCcw className="size-3.5" aria-hidden /> Restart…
        </Button>
      </div>
    </>
  );
}

// The newest lines at level error since just before it began. Reading them is a billed query, so past the first few
// issues it waits to be asked. `ready`: the deployments are known, which decide the window. While it waits and reads, it
// is as high as with its lines, so that the buttons under it stay where they are.
function ErrorLines({ i, failed, service, auto, ready }: { i: Issue; failed?: ActivityItem; service: string; auto: boolean; ready: boolean }) {
  const [asked, setAsked] = useState(false);
  const on = auto || asked;
  const ask = { env: i.env, services: [service], query: ERRORS };
  const r = useLogLines(on && ready ? ask : undefined, `since ${i.since ?? i.seenSince ?? "?"} ${failed?.id ?? ""}`, (now) => errorWindow(i, now, failed));
  const page = r.data?.page;
  const missing = page ? missingFrom(page) : [];
  if (!on)
    return (
      <Button size="sm" variant="ghost" className="mt-2 -ml-2.5" onClick={() => setAsked(true)}>
        <ScrollText className="size-3.5" aria-hidden /> Read its error lines
      </Button>
    );
  return (
    <section aria-label={`Error lines of ${i.name}`} className="mt-3 min-w-0 rounded-xl border border-line bg-panel-2 px-3 py-2">
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-[12.5px] text-fg-3">
        <span className="font-medium text-fg-2">Newest errors</span>
        {page && page.lines.length > 0 && (
          <Link href={logsHref({ ...ask, window: page.window })} className="text-accent hover:underline">{matchText(page)}</Link>
        )}
        {page && !page.lines.length && <span>{page.complete ? <>none since <Time at={page.window.from} /></> : "not everything could be read"}</span>}
        {!page && !r.error && <span>reading…</span>}
        {r.error && (
          <span className="text-degraded">
            {page ? "last refresh failed: " : ""}{unread(r.error)}{" "}
            <button type="button" className="text-accent hover:underline" onClick={() => r.mutate()}>Retry</button>
          </span>
        )}
        {missing.length > 0 && <span className="text-degraded" title={missing.join("; ")}>{missing[0]}</span>}
      </div>
      {!page && !r.error && <div aria-hidden className="mt-1.5 h-[99px]" />}
      {page && page.lines.length > 0 && <div className="mt-1.5"><LogLines page={page} max={LINES} /></div>}
    </section>
  );
}
