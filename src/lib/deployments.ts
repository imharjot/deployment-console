// The one rule for what counts as a deployment. ECS tells a rollout in separate service events (tasks started, targets
// registered, "deployment completed") that name neither the revision nor the commit; DescribeServices names both, but
// only for the deployments it still lists. This folds the two into one row per deployment, and finds the problems that
// happened outside one. The activity feed, the release history and the markers on charts are all made from these rows,
// so they can't disagree. Pure: src/lib/server/changes.ts reads and keeps the events.
import { parseImageRef, shaFromTag } from "./discover.ts";
import type { RawEvent, RawService } from "./types.ts";

const MIN = 60_000;
const START_TOLERANCE_MS = 5_000; // an event stamped just before the deployment's own creation time is still part of it
const QUIET_MS = 30 * MIN; // a rollout says something at least this often: a longer silence separates two happenings
const RESTORE_MS = 15 * MIN; // a rollback that names no target: the next completion within this is it finishing
const RUN_NEAR_MS = 10 * MIN; // a GitHub deploy run ends while its ECS deployment goes on, or at most this long before or after

// What DescribeServices said about a deployment while it was listed. The console keeps it, because ECS drops a
// deployment from the list soon after the next one replaces it.
export interface DeploymentFact {
  id: string; // "ecs-svc/1234567890123456789"
  startedAt: number;
  updatedAt: number;
  state: "running" | "completed" | "failed";
  revision?: number;
  sha?: string;
  reason?: string; // why it failed, in ECS's words
}

// superseded = a newer deployment replaced it before it finished. unseen = ECS had dropped the events that would tell.
// unmatched = a GitHub run says it deployed, and ECS, whose events of then are known, says nothing of it.
export type DeploymentOutcome = "running" | "completed" | "rolled back" | "failed" | "superseded" | "unseen" | "unmatched";

export interface DeployRun {
  ok: boolean; // succeeded; a failed one may have caused a rollback, given up waiting for ECS, or never have reached it
  at: number; // when it finished
  sha: string;
  title: string; // the commit's title
  url: string;
  actor?: string;
}

export interface Deployment {
  id: string;
  service: string; // ECS service name, or the repository's when only GitHub knows of it
  at: number; // when its outcome was known; while it runs, when it began
  outcome: DeploymentOutcome;
  startedAt?: number;
  startExact?: boolean; // from ECS itself; otherwise the first event of the rollout, some seconds later
  endedAt?: number;
  revision?: number;
  sha?: string;
  reason?: string;
  problems: number; // problem events on the way
  events: RawEvent[]; // everything ECS said about it, oldest first
  run?: DeployRun; // the GitHub run that caused it
  source: "ecs" | "github";
}

// Problems outside a deployment: tasks that keep failing, a target that turned unhealthy. One row per spell.
export interface ServiceProblem {
  id: string;
  service: string;
  at: number; // the latest
  since: number;
  count: number;
  message: string; // the latest one
  events: RawEvent[]; // oldest first, with what happened around them
}

// Written by the console where events are missing: before the first one it saw of a service, and between two when ECS had
// already dropped the ones in between.
export const GAP_MESSAGE = "events missing: ECS had dropped the ones before this moment when the console looked";

export const isSteady = (message: string) => /steady state/i.test(message);
const isGap = (message: string) => message === GAP_MESSAGE;
// Names are left out: every event of a service called "failover" would be a problem.
const NAMES = /\((?:service|target-group) [^)]+\)/g;
export const isProblem = (message: string) => /fail|unable|unhealthy|rolling back|stopped .* essential/i.test(message.replace(NAMES, ""));
// "(service api) has started 1 tasks" → "has started 1 tasks": the row already names the service.
export const eventText = (message: string) => message.replace(/^\(service [^)]+\) /, "");

const DONE = /\(deployment ([^)\s]+)\) deployment completed/i;
const FAILED = /\(deployment ([^)\s]+)\) deployment failed:? ?(.*)/i;
const BACK = /rolling back/i;
const BACK_TO = /rolling back to (?:deployment )?([\w/-]+)/i;

// The facts in one DescribeServices answer. The image is only known for the revision ECS runs now.
export function deploymentFacts(s: Pick<RawService, "deployments" | "taskDef">): DeploymentFact[] {
  const td = s.taskDef;
  return s.deployments.map((d) => {
    const revision = Number(d.taskDefinition.split(":").pop());
    const sha = td?.arn === d.taskDefinition ? shaFromTag(parseImageRef(td.image).tag) : undefined;
    return {
      id: d.id, startedAt: d.createdAt, updatedAt: d.updatedAt,
      state: d.rolloutState === "FAILED" ? "failed" : d.rolloutState === "IN_PROGRESS" ? "running" : "completed",
      ...(Number.isInteger(revision) && revision > 0 ? { revision } : {}), ...(sha ? { sha } : {}),
      ...(d.rolloutState === "FAILED" && d.rolloutReason ? { reason: d.rolloutReason } : {}),
    };
  });
}

// One service's events and facts as deployments and problems, newest first. `live`: the deployments ECS lists right now
// (undefined when it couldn't be asked); only one of those can still be running.
export function buildDeployments(
  service: string,
  events: RawEvent[],
  facts: DeploymentFact[],
  live?: ReadonlySet<string>,
): { deployments: Deployment[]; problems: ServiceProblem[] } {
  // ECS reports "steady state" in the same instant as the completion before it: a steady event closes, so it goes last.
  const asc = [...events].sort((a, b) => a.at - b.at || Number(isSteady(a.message)) - Number(isSteady(b.message)));
  const factOf = new Map(facts.map((f) => [f.id, f]));
  const byId = new Map<string, Deployment>();
  const restored = new Map<string, number>(); // what a rollback went back to → when: finishing it isn't a deployment
  const problems: ServiceProblem[] = [];
  let chunk: RawEvent[] = []; // events since the service was last at rest, not yet part of anything
  let rested = false; // the chunk's beginning was seen, not cut off by what ECS had dropped
  let back: { d: Deployment; to?: string } | undefined; // the rollback in progress

  // What is left when nothing claims it: tasks replaced or scaled (only worth a row when something failed).
  const flush = (list = chunk) => {
    const bad = list.filter((e) => isProblem(e.message));
    if (bad.length) {
      const newest = bad[bad.length - 1];
      problems.push({
        id: `problem:${bad[0].id}`, service, at: newest.at, since: bad[0].at, count: bad.length, message: eventText(newest.message), events: list,
      });
    }
    if (list === chunk) chunk = [];
  };
  // A deployment that ends with `e` takes the chunk's events, except those from before it began.
  const open = (id: string, at: number, outcome: DeploymentOutcome, reason?: string): Deployment => {
    const f = factOf.get(id);
    let mine = chunk;
    if (f) {
      const cut = f.startedAt - START_TOLERANCE_MS;
      flush(chunk.filter((e) => e.at < cut));
      mine = chunk.filter((e) => e.at >= cut);
    }
    chunk = [];
    const bad = mine.filter((e) => isProblem(e.message) && !FAILED.test(e.message) && !BACK.test(e.message)).length;
    // Without ECS's own start time the first event stands in, unless something else may have been going on before it.
    const guess = mine.length > 1 && rested && !bad ? mine[0].at : undefined;
    const startedAt = f?.startedAt ?? guess;
    const why = f?.reason ?? reason;
    const d: Deployment = {
      id, service, at, outcome, problems: bad, events: mine, source: "ecs", endedAt: at,
      ...(startedAt !== undefined ? { startedAt } : {}), ...(f ? { startExact: true } : {}),
      ...(f?.revision ? { revision: f.revision } : {}), ...(f?.sha ? { sha: f.sha } : {}), ...(why ? { reason: why } : {}),
    };
    byId.set(id, d);
    return d;
  };

  for (const e of asc) {
    if (isSteady(e.message) || isGap(e.message)) {
      flush();
      rested = isSteady(e.message);
      continue;
    }
    if (chunk.length && e.at - chunk[chunk.length - 1].at > QUIET_MS) {
      flush();
      rested = true;
    }
    const done = DONE.exec(e.message)?.[1];
    const failed = FAILED.exec(e.message);
    if (done && back && (back.to ? back.to === done : e.at - back.d.at <= RESTORE_MS)) {
      restored.set(done, back.d.at);
      back.d.events.push(e);
      back.d.endedAt = e.at;
      back = undefined;
      rested = true;
      continue;
    }
    chunk.push(e);
    if (done) {
      if (byId.has(done)) flush(); // it said so before
      else open(done, e.at, "completed");
      rested = true;
      continue;
    }
    if (failed) open(failed[1], e.at, "failed", failed[2].replace(/\s*rolling back.*$/i, "").replace(/\.$/, ""));
    if (BACK.test(e.message)) {
      const last = [...byId.values()].findLast((d) => d.outcome === "failed" || d.outcome === "rolled back");
      let d = last && e.at - last.at <= RESTORE_MS ? last : undefined;
      if (d && !failed) {
        d.events.push(...chunk);
        chunk = [];
      }
      // ECS usually says which deployment failed first. When it didn't, the listing may still know.
      const listed = facts.find((f) => f.state === "failed" && !byId.has(f.id) && Math.abs(f.updatedAt - e.at) <= 2 * MIN);
      d ??= open(listed?.id ?? `rollback:${e.id}`, e.at, "rolled back");
      d.outcome = "rolled back";
      const to = BACK_TO.exec(e.message)?.[1];
      if (to) restored.set(to, d.at);
      back = { d, to };
    } else if (back && !failed && e.at - back.d.at <= RESTORE_MS) {
      back.d.events.push(...chunk); // tasks starting and stopping while it goes back
      chunk = [];
    }
  }

  // Deployments no event speaks for: still running, replaced before they finished, or older than the events.
  const began = [...facts.map((f) => f.startedAt), ...[...byId.values()].map((d) => d.startedAt ?? d.at)];
  const newest = Math.max(0, ...facts.map((f) => f.startedAt), ...[...byId.values()].map((d) => d.at));
  const gaps = asc.flatMap((e, i) => (isGap(e.message) ? [{ from: asc[i - 1]?.at ?? 0, to: e.at }] : []));
  // One last seen running has ended, but how is only known when no events are missing between it and the next one.
  const ended = (f: DeploymentFact): DeploymentOutcome => {
    const next = Math.min(...began.filter((t) => t > f.startedAt)); // Infinity when it was the last
    return gaps.some((g) => g.to > f.startedAt && g.from < next) ? "unseen" : "superseded";
  };
  for (const f of facts) {
    if (byId.has(f.id) || f.startedAt >= (restored.get(f.id) ?? Infinity) - START_TOLERANCE_MS) continue;
    const running = f.state === "running" && f.startedAt >= newest && (live?.has(f.id) ?? true);
    const mine = running ? chunk.filter((e) => e.at >= f.startedAt - START_TOLERANCE_MS) : [];
    if (running) {
      flush(chunk.filter((e) => e.at < f.startedAt - START_TOLERANCE_MS));
      chunk = [];
    }
    byId.set(f.id, {
      id: f.id, service, outcome: f.state === "running" ? (running ? "running" : ended(f)) : f.state,
      at: f.state === "failed" ? f.updatedAt : f.startedAt,
      startedAt: f.startedAt, startExact: true, problems: mine.filter((e) => isProblem(e.message)).length, events: mine, source: "ecs",
      ...(f.state === "failed" ? { endedAt: f.updatedAt } : {}),
      ...(f.revision ? { revision: f.revision } : {}), ...(f.sha ? { sha: f.sha } : {}), ...(f.reason ? { reason: f.reason } : {}),
    });
  }
  flush();
  const byTime = <T extends { at: number }>(list: T[]) => list.sort((a, b) => b.at - a.at);
  return { deployments: byTime([...byId.values()]), problems: byTime(problems) };
}

const sameSha = (a: string, b: string) => a.startsWith(b) || b.startsWith(a);

// How long before its beginning or after its end a moment lies; 0 = while it went on. One still running has no end yet.
const outside = (d: Deployment, at: number) =>
  Math.max(0, (d.startedAt ?? d.at) - at, at - (d.outcome === "running" ? Infinity : (d.endedAt ?? d.at)));
const wentWrong = (d: Deployment) => d.outcome === "failed" || d.outcome === "rolled back";

// A finished GitHub deploy run lends its commit, author and link to the ECS deployment it caused, whose outcome stays
// ECS's: many workflows end before the rollout does. It is one of the repository's services', it went on when the run
// ended or nearly so, and its image never carries another commit. A failed run needs the same commit, or a deployment
// that failed too. The closest pair wins, the same commit first. A run no deployment matches is a row of its own. It
// counts as a deployment only where ECS couldn't have told: no ECS services there, or events already dropped.
// `ecsSince`: the ECS services whose deployments are known, and from when.
export function mergeRuns(
  deployments: Deployment[],
  runs: (DeployRun & { id: string; services: string[]; repo: string })[],
  ecsSince: ReadonlyMap<string, number> = new Map(),
): Deployment[] {
  const out = deployments.map((d) => ({ ...d }));
  const pairs = runs.flatMap((r) => out.flatMap((d) => {
    const same = !!d.sha && sameSha(d.sha, r.sha);
    const away = outside(d, r.at);
    if (d.source !== "ecs" || !r.services.includes(d.service) || away > RUN_NEAR_MS || (d.sha && !same) || !(r.ok || same || wentWrong(d))) return [];
    return [{ r, d, away, rank: (same ? 0 : 2) + (r.ok || wentWrong(d) ? 0 : 1) }];
  }));
  pairs.sort((a, b) => a.rank - b.rank || a.away - b.away || Math.abs(a.d.at - a.r.at) - Math.abs(b.d.at - b.r.at));
  const used = new Set<string>(); // a run deploys each of its services once
  for (const { r, d } of pairs) {
    if (d.run || used.has(`${r.id} ${d.service}`)) continue;
    used.add(`${r.id} ${d.service}`);
    const { ok, at, sha, title, url, actor } = r;
    Object.assign(d, { run: { ok, at, sha, title, url, actor }, sha: d.sha ?? sha });
  }
  for (const { id, services, repo, ...run } of runs) {
    if (services.some((s) => used.has(`${id} ${s}`))) continue;
    const told = services.every((s) => (ecsSince.get(s) ?? Infinity) <= run.at - RUN_NEAR_MS);
    out.push({
      id, service: services.length === 1 ? services[0] : repo, at: run.at, outcome: !run.ok ? "failed" : told ? "unmatched" : "completed",
      endedAt: run.at, sha: run.sha, problems: 0, events: [], run, source: "github",
    });
  }
  return out.sort((a, b) => b.at - a.at);
}

// How long it took, when both ends are known.
export const tookMs = (d: Pick<Deployment, "startedAt" | "endedAt">) =>
  (d.startedAt !== undefined && d.endedAt !== undefined ? d.endedAt - d.startedAt : undefined);

const WORD: Record<DeploymentOutcome, string> = {
  completed: "Deployed", running: "Deploying", "rolled back": "Rolled back", failed: "Deployment failed", superseded: "Replaced before it finished",
  unseen: "Deployment, outcome not seen", unmatched: "GitHub deploy succeeded, no matching ECS deployment seen",
};

// "Deployed · revision 60 · 1a2b3c4": what is known, and nothing about what isn't.
export const deploymentTitle = (d: Pick<Deployment, "outcome" | "revision" | "sha">) =>
  [WORD[d.outcome], ...(d.revision ? [`revision ${d.revision}`] : []), ...(d.sha ? [d.sha.slice(0, 7)] : [])].join(" · ");

export interface DeployMarker {
  at: number;
  service: string;
  sha?: string;
  revision?: number;
  title: string;
  url?: string;
  source: "github" | "ecs";
  kind: "deploy" | "rollback" | "failed";
}

// The deployments as chart markers, oldest first: those that changed, or tried to change, what runs. One still running
// isn't there yet, and a GitHub run that failed on its own, or that ECS knows nothing of, changed nothing.
export function deployMarkers(deployments: Deployment[], nameOf: (service: string) => string = (s) => s): DeployMarker[] {
  return deployments
    .filter((d) => d.outcome === "completed" || (d.source === "ecs" && (d.outcome === "rolled back" || d.outcome === "failed")))
    .map((d): DeployMarker => ({
      at: d.at, service: nameOf(d.service), source: d.source,
      title: d.run?.title ?? [deploymentTitle(d), ...(d.reason ? [d.reason] : [])].join(" · ").slice(0, 200),
      kind: d.outcome === "completed" ? "deploy" : d.outcome === "failed" ? "failed" : "rollback",
      ...(d.sha ? { sha: d.sha } : {}), ...(d.revision ? { revision: d.revision } : {}), ...(d.run ? { url: d.run.url } : {}),
    }))
    .sort((a, b) => a.at - b.at);
}
