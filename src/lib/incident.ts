// What an incident needs beside the list of issues: which deployments came before and during one, why its task stopped, which
// moment's logs to open, and whose requests to chart. Pure: the blocks in src/components/dashboards/incident-issues.tsx
// draw it from what /api/issues, /api/activity and /api/overview answer.
import type { IssuesStatus } from "./issues-status.ts";
import { MAX_RANGE_DAYS } from "./timerange.ts";
import type { ActivityItem, Issue, LogWindow, PropertyItem, ResourceView } from "./types.ts";

const MIN = 60_000;
const DAY = 1440 * MIN;
const LEAD_MS = 10 * MIN; // what led to a problem was logged before the console saw it
const AFTER_MS = 20 * MIN;
const SEEN_LATE_MS = 60 * MIN; // first seen this long after a failure at most, it still began with it
const ROLLOUT_FAILED = /\brollout failed\b/; // the words of failureText() in status.ts
const MAX_ERROR_WINDOW_MS = 6 * 60 * MIN; // a filtered read is billed per GB, and the page repeats it
const MAX_LOG_READS = 5;
const MAX_REQUEST_ENVS = 3;

export const issueId = (i: Pick<Issue, "env" | "key">) => `${i.env}/${i.key}`;
export const serviceOf = (i: Pick<Issue, "kind" | "key">) => (i.kind === "service" ? i.key.slice(i.key.indexOf(":") + 1) : undefined);

// When it began, as far as anyone saw: exactly, or "at least since".
const beganAt = (i: Pick<Issue, "since" | "seenSince">) => i.since ?? i.seenSince;

// A failed rollout is listed at the moment it failed, so its first event says when it began.
const deployStart = (d: ActivityItem) => d.events?.[0]?.at ?? d.at;

// How far back its deployments are read, in days: to a week before it began, 30 days at most.
export const deployDays = (i: Pick<Issue, "since" | "seenSince">, now: number) =>
  Math.min(MAX_RANGE_DAYS, 7 + Math.max(0, Math.ceil((now - (beganAt(i) ?? now)) / DAY)));

export interface DeploymentsAround {
  last?: ActivityItem; // the newest one
  before?: ActivityItem; // the newest that had begun when the issue did; the last one when nobody knows when that was
  failed?: ActivityItem; // the failed rollout the issue is about, or that happened during it: its hours are the ones to read
}

// Its service's deployments, as an issue needs them. A rollout that failed before the issue is only its start when the
// console first looked (or looked again) shortly after; one of days ago is another matter, unless a reason names it.
export function deploymentsAround(items: readonly ActivityItem[], i: Issue, now: number): DeploymentsAround {
  const mine = items.filter((x) => x.kind === "deploy" && x.service === i.name).sort((a, b) => b.at - a.at);
  const began = beganAt(i);
  const last = mine[0];
  const before = began === undefined ? last : mine.find((d) => deployStart(d) <= began);
  const named = i.source === "rollout" || i.reasons.some((r) => ROLLOUT_FAILED.test(r));
  const from = i.since ?? (i.seenSince ?? now) - SEEN_LATE_MS;
  const failed = named ? mine.find((d) => d.tone === "bad") : [last, before].find((d) => d?.tone === "bad" && d.at >= from);
  return { last, before, failed };
}

// The newest task that died by itself. The overview marks those "bad" among a service's tasks; a task that scaling, a
// deployment or a person stopped is not a reason.
export function stoppedTask(view: Pick<ResourceView, "properties"> | undefined): PropertyItem | undefined {
  return view?.properties
    .find((g) => g.title === "Tasks")?.items
    .filter((t) => t.tone === "bad" && t.label.startsWith("Stopped"))
    .sort((a, b) => (b.at ?? 0) - (a.at ?? 0))[0];
}

// Where its newest error lines are looked for: from just before it (or the failed rollout it came with) began until now.
export function errorWindow(i: Pick<Issue, "since" | "seenSince">, now: number, failed?: ActivityItem): LogWindow {
  const began = Math.min(beganAt(i) ?? Infinity, failed ? deployStart(failed) : Infinity);
  return { from: began === Infinity ? now - 60 * MIN : Math.max(began - LEAD_MS, now - MAX_ERROR_WINDOW_MS), to: now };
}

// The moment to look at: the failed rollout from its start to its end, else when the issue began.
export function momentWindow(i: Pick<Issue, "since" | "seenSince">, now: number, failed?: ActivityItem): LogWindow {
  const start = failed ? deployStart(failed) : (beganAt(i) ?? now);
  return { from: start - LEAD_MS, to: Math.min(now, (failed?.at ?? start) + AFTER_MS) };
}

// The issues whose error lines are read without being asked (issueId): the first few services known to be broken.
export function readsLogs(issues: readonly Issue[]): Set<string> {
  return new Set(issues.filter((i) => i.kind === "service" && i.state !== "UNKNOWN").slice(0, MAX_LOG_READS).map(issueId));
}

// The environments whose requests the incident view charts: those with issues, worst first (the list's own order), else
// the protected ones, which are what people would report.
export function requestEnvs(issues: readonly { env: string }[], envs: readonly { id: string; protected: boolean }[]): string[] {
  const hit = [...new Set(issues.map((i) => i.env).filter(Boolean))];
  const guarded = envs.filter((e) => e.protected);
  return (hit.length ? hit : (guarded.length ? guarded : envs.slice(0, 1)).map((e) => e.id)).slice(0, MAX_REQUEST_ENVS);
}

// What an empty list means: only a complete, recent look may say that nothing is wrong.
export function noIssuesText(s: Exclude<IssuesStatus, "issues" | "unread">): string {
  return {
    clear: "No open issues.", partial: "No issues in what could be read; part of it couldn't be.",
    nothing: "No environments to check yet.", checking: "Checking…", unknown: "Issues are unknown: the last check failed.",
  }[s];
}
