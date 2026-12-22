// What changed in an environment: deployments, problems, console actions and CI runs, the releases each environment
// runs, and the deployment markers on charts. All of it is made from the same rows (../deployments.ts), so the pages can't
// disagree. ECS keeps only the newest 100 events of a service (a week or two for a busy one) and lists a deployment only
// until the next one, so the console keeps both as it sees them: from the background sampler and whenever a page asks.
import "server-only";
import { actionTitle } from "../audit-rules.ts";
import { compareWhy, type DeployClass } from "../ci-rules.ts";
import {
  GAP_MESSAGE, buildDeployments, deployMarkers, deploymentFacts, deploymentTitle, eventText, isProblem, mergeRuns, tookMs, type DeployMarker,
  type DeployRun, type Deployment, type DeploymentFact, type ServiceProblem,
} from "../deployments.ts";
import { parseImageRef } from "../discover.ts";
import { duration } from "../duration.ts";
import { releaseStep } from "../observe-rules.ts";
import type {
  ActivityFeed, ActivityItem, AuditOperation, CiRun, EnvInfo, EnvName, RawEvent, RawService, ReleaseDeploy, ReleaseStage, ReleaseStep, ReleaseView,
  ReleasesView,
} from "../types.ts";
import { auditPage } from "./audit.ts";
import { cached } from "./cache.ts";
import { BRANCH_RUNS, deployClassifier, migrationsChanged, recentRuns } from "./ci.ts";
import { events as eventsOf, overview, settle } from "./console.ts";
import { getDb } from "./db.ts";
import { catalog, consoleConfig, envInfo, listEnvs, servicesOf, unreadRegions, workloadsOf, type Catalog } from "./discovery.ts";
import { HttpError, errText } from "./errors.ts";
import { getCi } from "./sources.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const KEEP_DAYS = 180; // of ECS events and deployments
const ECS_KEEPS = 100; // events per service: a full list means older ones may be gone
const LATE_MS = 10 * 60_000;
const LEAD_MS = DAY; // read before the range, so a rollout that began just before it is whole (ECS says "steady" every 6 h)
const MAX_EVENTS = 20_000; // read for one answer
const MAX_ITEMS = 500; // sent in one answer
const MAX_ACTIONS = 200; // console actions in one answer
const RECENT = 5; // deployments shown per service on Releases

export interface Span {
  from: number;
  to: number;
}

const apps = (cat: Catalog) => [...cat.meta.values()].filter((m) => !m.infra && !m.hidden);
const clusterKey = (env: EnvInfo) => env.clusterArn ?? `${env.region}/${env.cluster}`;

// ---------- keeping what ECS forgets ----------

// What was last written per service, so an unchanged service costs no database call.
const written = new Map<string, { at: number; mark: string }>();
let prunedAt = 0;
const KEY = ["cluster", "service", "id"]; // of both tables

// Several rows in one statement. A row seen before is replaced: ECS never changes an event, and what it says about a
// deployment only gets newer.
async function upsert(table: string, cols: string[], keys: string[], rows: unknown[][]) {
  if (!rows.length) return;
  // The commit is only listed while a revision is the current one: once known, it stays.
  const value = (c: string) => (c === "sha" || c === "revision" ? `COALESCE(excluded.${c}, ${table}.${c})` : `excluded.${c}`);
  const set = cols.filter((c) => !keys.includes(c)).map((c) => `${c} = ${value(c)}`);
  const one = `(${cols.map(() => "?").join(", ")})`;
  const insert = `INSERT INTO ${table} (${cols.join(", ")}) VALUES ${rows.map(() => one).join(", ")}`;
  await (await getDb()).run(`${insert} ON CONFLICT (${keys.join(", ")}) DO UPDATE SET ${set.join(", ")}`, rows.flat());
}

const newestKept = async (cluster: string, service: string): Promise<number> => {
  const db = await getDb();
  const r = await db.get<{ at: number | null }>("SELECT MAX(at) AS at FROM ecs_events WHERE cluster = ? AND service = ?", [cluster, service]);
  return Number(r?.at ?? 0);
};

// Keeps the events and deployments of these services (as DescribeServices answered them). Called by the sampler on every
// round and by the pages below; throws when the database can't be written.
export async function recordServices(env: EnvInfo, services: RawService[]): Promise<void> {
  const cluster = clusterKey(env);
  for (const s of services) {
    const events = s.events ?? [];
    const facts = deploymentFacts(s);
    const key = `${cluster}/${s.name}`;
    const newest = Math.max(0, ...events.map((e) => e.at));
    const mark = JSON.stringify([events[0]?.id, events.length, facts]);
    const last = written.get(key);
    if (last?.mark === mark) continue;
    const upTo = last?.at ?? (await newestKept(cluster, s.name));
    const oldest = Math.min(...events.map((e) => e.at));
    // A full list that doesn't reach what is kept (or the first list of a service) has older events ECS had dropped: the
    // history says so instead of looking complete. A shorter list is everything there ever was.
    const missed = events.length >= ECS_KEEPS && oldest > upTo;
    const gap: RawEvent[] = missed ? [{ id: `gap:${oldest}`, at: oldest - 1, message: GAP_MESSAGE }] : [];
    // The last minutes again: an event can turn up a little after a newer one.
    const added = [...gap, ...events.filter((e) => e.at >= upTo - LATE_MS)];
    await upsert(
      "ecs_events", ["cluster", "service", "id", "at", "message"], KEY, added.map((e) => [cluster, s.name, e.id, e.at, e.message.slice(0, 2000)]),
    );
    await upsert(
      "ecs_deployments", ["cluster", "service", "id", "started_at", "updated_at", "state", "revision", "sha", "reason"], KEY,
      facts.map((f) => [cluster, s.name, f.id, f.startedAt, f.updatedAt, f.state, f.revision, f.sha, f.reason]),
    );
    written.set(key, { at: Math.max(newest, upTo), mark });
  }
  if (Date.now() - prunedAt < HOUR) return;
  prunedAt = Date.now();
  const db = await getDb();
  await db.run("DELETE FROM ecs_events WHERE at < ?", [prunedAt - KEEP_DAYS * DAY]);
  await db.run("DELETE FROM ecs_deployments WHERE started_at < ?", [prunedAt - KEEP_DAYS * DAY]);
}

// The sampler's call: what one environment's services said, kept. Never stops the sampler.
export async function recordEnv(env: EnvInfo): Promise<void> {
  if (!env.cluster) return;
  await recordServices(env, await servicesOf(env.cluster, env.region));
}

interface Kept {
  events: Map<string, RawEvent[]>;
  facts: Map<string, DeploymentFact[]>;
  since: Map<string, number>; // service → events are missing before this moment; none when nothing is
}

interface DeploymentRow {
  service: string;
  id: string;
  started_at: number;
  updated_at: number;
  state: DeploymentFact["state"];
  revision: number | null;
  sha: string | null;
  reason: string | null;
}

async function readKept(cluster: string, { from, to }: Span): Promise<Kept> {
  const db = await getDb();
  const push = <T>(m: Map<string, T[]>, k: string, v: T) => void (m.get(k) ?? m.set(k, []).get(k)!).push(v);
  const out: Kept = { events: new Map(), facts: new Map(), since: new Map() };
  const [rows, deps, gaps] = await Promise.all([
    db.all<{ service: string; id: string; at: number; message: string }>(
      "SELECT service, id, at, message FROM ecs_events WHERE cluster = ? AND at BETWEEN ? AND ? ORDER BY at DESC LIMIT ?",
      [cluster, from - LEAD_MS, to + HOUR, MAX_EVENTS],
    ),
    db.all<DeploymentRow>("SELECT * FROM ecs_deployments WHERE cluster = ? AND started_at BETWEEN ? AND ?", [cluster, from - LEAD_MS, to]),
    db.all<{ service: string; at: number }>(
      "SELECT service, MAX(at) AS at FROM ecs_events WHERE cluster = ? AND message = ? GROUP BY service", [cluster, GAP_MESSAGE],
    ),
  ]);
  for (const r of rows) push(out.events, r.service, { id: r.id, at: Number(r.at), message: r.message });
  for (const r of deps)
    push(out.facts, r.service, {
      id: r.id, startedAt: Number(r.started_at), updatedAt: Number(r.updated_at), state: r.state,
      ...(r.revision ? { revision: Number(r.revision) } : {}), ...(r.sha ? { sha: r.sha } : {}), ...(r.reason ? { reason: r.reason } : {}),
    });
  for (const r of gaps) out.since.set(r.service, Number(r.at));
  // Cut at the limit: what came before the oldest event read isn't in this answer.
  const cut = rows.length === MAX_EVENTS ? Number(rows[rows.length - 1].at) : 0;
  if (cut) for (const s of out.events.keys()) out.since.set(s, Math.max(out.since.get(s) ?? 0, cut));
  return out;
}

interface Changes {
  deployments: Deployment[]; // those around the range too: a GitHub run may still belong to one of them
  problems: ServiceProblem[];
  events: { service: string; e: RawEvent }[]; // every event in the range
  history: { service: string; since: number }[]; // services whose events are missing before a moment in the range
  known: Map<string, number>; // services whose deployments ECS itself carries out → from when they are known
  notes: string[]; // what couldn't be read
}

const byId = <T extends { id: string }>(kept: T[] = [], live: T[] = []) => [...new Map([...kept, ...live].map((x) => [x.id, x])).values()];

// An environment's deployments and problems from ECS in a time range: what ECS says now, and what the console kept.
async function ecsChanges(env: EnvInfo, cat: Catalog, span: Span): Promise<Changes> {
  const notes: string[] = [];
  const out: Changes = { deployments: [], problems: [], events: [], history: [], known: new Map(), notes };
  if (!env.cluster) return out; // a docker compose host: no ECS services
  const read = await settle(servicesOf(env.cluster, env.region));
  if (!read.ok) notes.push(`ECS services unreadable: ${read.error}`);
  const live: RawService[] = [];
  for (const s of read.ok ? read.value : []) {
    if (s.events) live.push(s);
    else {
      const ev = await settle(eventsOf(env.id, s.name));
      if (!ev.ok) notes.push(`ECS events of ${cat.meta.get(s.name)?.name ?? s.name} unreadable: ${ev.error}`);
      live.push({ ...s, events: ev.ok ? ev.value : [] });
    }
  }
  const kept = await settle(recordServices(env, live).then(() => readKept(clusterKey(env), span)));
  if (!kept.ok) notes.push(`older history unreadable: ${kept.error}`);
  const seen = new Map(live.map((s) => [s.name, s]));
  const hidden = (id: string) => {
    const m = cat.meta.get(id);
    return m ? m.infra || m.hidden : false; // a service that is gone keeps its history
  };
  const inside = (t: number) => t >= span.from && t <= span.to;
  for (const service of new Set([...seen.keys(), ...(kept.ok ? [...kept.value.events.keys(), ...kept.value.facts.keys()] : [])])) {
    if (hidden(service)) continue;
    const s = seen.get(service);
    const events = byId(kept.ok ? kept.value.events.get(service) : [], s?.events);
    const known = kept.ok ? (kept.value.facts.get(service) ?? []) : [];
    const facts = byId(known, s ? deploymentFacts(s).map((f) => ({ ...known.find((k) => k.id === f.id), ...f })) : []);
    const built = buildDeployments(service, events, facts, s ? new Set(s.deployments.map((d) => d.id)) : read.ok ? new Set() : undefined);
    out.deployments.push(...built.deployments);
    out.problems.push(...built.problems.filter((p) => p.at >= span.from && p.since <= span.to));
    out.events.push(...events.filter((e) => inside(e.at)).map((e) => ({ service, e })));
    // Without the console's own history, a full list from ECS is all there is to go by.
    const listed = !kept.ok && s?.events && s.events.length >= ECS_KEEPS ? Math.min(...s.events.map((e) => e.at)) : 0;
    const since = Math.max(kept.ok ? (kept.value.since.get(service) ?? 0) : listed, Date.now() - KEEP_DAYS * DAY);
    if (since > span.from) out.history.push({ service, since });
    if ((s?.deploymentController ?? "ECS") === "ECS") out.known.set(service, since); // CodeDeploy's leave no deployment events
  }
  return out;
}

// ---------- GitHub: the commit behind a deployment ----------

const DEPLOY_NAME = /deploy|release|publish/i;
// A run shown as a deploy of `env`: bound to it, or, for display only and never for safety (that is ci.ts), an unbound
// workflow named like a deploy on its branch.
const deploysTo = (c: DeployClass, run: CiRun, env: EnvInfo) =>
  (c.scope === "bound" ? c.env?.id === env.id : run.branch === env.branch && DEPLOY_NAME.test(run.workflow));

type Run = CiRun & { services: string[]; deploys: boolean };

const OLDER_PAGE = 100; // GitHub's largest page
const OLDER_PAGES = 3; // per repository and answer: with the newest 50, up to 350 runs
const OLDER_TTL_MS = 10 * 60_000; // older runs hardly change, and every page is a request to GitHub

// A branch's runs created in a time range, newest first. The newest 50 are the entry every reader of the branch shares;
// what they don't reach is read in pages. `since`: runs before it may exist and aren't here.
async function runsIn(repo: string, branch: string, { from, to }: Span): Promise<{ runs: CiRun[]; since?: number; error?: string }> {
  const runs = new Map<number, CiRun>();
  let page = await recentRuns(repo, branch, BRANCH_RUNS);
  let full = page.length >= BRANCH_RUNS;
  let since = Infinity;
  for (let n = 0; ; n++) {
    for (const r of page) runs.set(r.id, runs.get(r.id) ?? r); // a page begins with the run the one before ended on
    if (!full) return { runs: [...runs.values()] }; // the branch's first run is here
    since = Math.min(since, ...page.map((r) => Date.parse(r.createdAt)));
    if (since <= from) return { runs: [...runs.values()] };
    if (n === OLDER_PAGES) return { runs: [...runs.values()], since };
    const older = await settle(recentRuns(repo, branch, OLDER_PAGE, { to: Math.min(since, to) }, OLDER_TTL_MS));
    if (!older.ok) return { runs: [...runs.values()], since, error: older.error };
    page = older.value;
    full = page.length >= OLDER_PAGE;
  }
}

// The runs on the environment's branch, per repository, with the services each repository belongs to. Without a repository
// or a token there are none, and everything else still works.
async function branchRuns(env: EnvInfo, cat: Catalog, span: Span): Promise<{ runs: Run[]; notes: string[]; hint?: string }> {
  // Services with a repository, and the declared workloads that name one (a docker compose host has only those).
  const workloads = Object.values(workloadsOf(consoleConfig().config, env.id));
  const owners = [...apps(cat).map((m) => ({ id: m.id, repo: m.repo })), ...workloads.map((w) => ({ id: w.name, repo: w.repo }))];
  const repos = new Map<string, string[]>();
  for (const o of owners) if (o.repo) repos.set(o.repo, [...(repos.get(o.repo) ?? []), o.id]);
  if (!repos.size) return { runs: [], notes: [], hint: "No repository is connected, so commits and CI runs aren't shown." };
  if (!env.branch) return { runs: [], notes: [], hint: `No branch is known to deploy to ${env.label}, so commits and CI runs aren't shown.` };
  const classify = await settle(deployClassifier());
  const { branch } = env;
  const got = await Promise.all([...repos].map(async ([repo, services]) => ({ repo, services, r: await settle(runsIn(repo, branch, span)) })));
  const bad = got.filter((x) => !x.r.ok);
  const why = bad.map((x) => (x.r.ok ? "" : x.r.error));
  if (why.some((w) => /GITHUB_TOKEN is not set|not connected/i.test(w)))
    return { runs: [], notes: [], hint: "GitHub isn't connected, so commits and CI runs aren't shown." };
  const deploys = (run: CiRun) => (classify.ok ? deploysTo(classify.value(run), run, env) : DEPLOY_NAME.test(run.workflow));
  return {
    runs: got.flatMap(({ r, services }) => (r.ok ? r.value.runs.map((run) => ({ ...run, services, deploys: deploys(run) })) : [])),
    notes: [
      ...bad.map((x, i) => `GitHub runs of ${x.repo} unreadable: ${why[i]}`),
      ...got.flatMap(({ repo, r }) => {
        if (!r.ok || r.value.since === undefined) return [];
        return [`GitHub runs of ${repo} are listed from ${utc(r.value.since)} only${r.value.error ? `: ${r.value.error}` : ""}`];
      }),
      ...(classify.ok ? [] : [`which runs deploy here is unknown: ${classify.error}`]),
    ],
  };
}

const FAILED_RUN = new Set(["failure", "timed_out", "startup_failure"]);
const shortRepo = (r: Run) => r.repo.split("/").pop() ?? r.repo;
// A deploy run that ended one way or the other: a deployment, or the reason for one. The others are CI runs.
const isDeployment = (r: Run) => r.deploys && r.status === "completed" && (r.conclusion === "success" || FAILED_RUN.has(r.conclusion ?? ""));
const deployRun = (r: Run): DeployRun & { id: string; services: string[]; repo: string } => ({
  id: `run:${r.id}:${r.attempt}`, ok: r.conclusion === "success", at: Date.parse(r.updatedAt), sha: r.sha, title: r.title, url: r.url, actor: r.actor,
  services: r.services, repo: shortRepo(r),
});
// The environment's deployments in the range. The two sources are joined first: a run that ended in the range may belong
// to a rollout that ended after it.
const deploymentsIn = (ecs: Changes, runs: Run[], { from, to }: Span): Deployment[] =>
  mergeRuns(ecs.deployments, runs.filter(isDeployment).map(deployRun), ecs.known).filter((d) => d.at >= from && d.at <= to);

const nameIn = (cat: Catalog) => (service: string) => cat.meta.get(service)?.name ?? service;

// The deployments of an environment as chart markers, for exactly the range asked for. Whatever source is missing is said
// in the note, never silently.
export async function markers(env: EnvInfo, cat: Catalog, span: Span): Promise<{ deploys: DeployMarker[]; deploysNote?: string }> {
  const [ecs, gh] = await Promise.all([ecsChanges(env, cat, span), branchRuns(env, cat, span)]);
  const name = nameIn(cat);
  const short = ecs.history.map((h) => name(h.service));
  const notes = [...ecs.notes, ...gh.notes, ...(short.length ? [`deployments of ${short.join(", ")} are known for part of this range only`] : [])];
  const deploys = deployMarkers(deploymentsIn(ecs, gh.runs, span), name);
  return { deploys, ...(notes.length ? { deploysNote: notes.join(" · ") } : {}) };
}

// ---------- activity ----------

const TONE: Record<Deployment["outcome"], ActivityItem["tone"]> = {
  completed: "ok", running: "info", "rolled back": "bad", failed: "bad", superseded: "warn", unseen: "warn", unmatched: "warn",
};
const ACTION: Record<AuditOperation["outcome"], ActivityItem["tone"]> = { ok: "ok", error: "bad", running: "info", unknown: "warn", unrecorded: "warn" };

const utc = (at: number) => `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`;
const plural = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;

function deploymentDetail(d: Deployment): string | undefined {
  const took = tookMs(d);
  return [
    d.run?.title, d.reason,
    took === undefined ? undefined : `took ${d.startExact ? "" : "about "}${duration(took)}`,
    d.problems ? `${plural(d.problems, "problem")} on the way` : undefined,
    d.run && !d.run.ok && (d.outcome === "completed" || d.outcome === "running") ? "its GitHub run failed" : undefined,
  ].filter(Boolean).join(" · ") || undefined;
}

// Everything that changed in an environment in a time range, newest first: one row per deployment with ECS's own events
// inside it, one per spell of problems, one per console action, one per CI run. `events` adds every ECS event as a row.
export async function activity(envId: EnvName, span: Span, o: { events?: boolean } = {}): Promise<ActivityFeed> {
  const env = await envInfo(envId);
  const cat = await catalog(env.id);
  const name = nameIn(cat);
  const [ecs, gh, audit] = await Promise.all([
    ecsChanges(env, cat, span), branchRuns(env, cat, span), settle(auditPage({ env: env.id, from: span.from, to: span.to, limit: MAX_ACTIONS })),
  ]);
  const items: ActivityItem[] = [];
  const add = (i: ActivityItem) => items.push({ ...i, env: env.id });

  for (const d of deploymentsIn(ecs, gh.runs, span))
    add({
      id: `deploy:${d.service}:${d.id}`, at: d.at, kind: "deploy", tone: TONE[d.outcome], service: name(d.service),
      title: deploymentTitle(d), detail: deploymentDetail(d),
      ...(d.run ? { url: d.run.url, user: d.run.actor } : {}), ...(d.events.length ? { events: d.events } : {}),
    });
  for (const p of ecs.problems)
    add({
      id: `${p.service}:${p.id}`, at: p.at, kind: "problem", tone: "bad", service: name(p.service),
      title: p.count > 1 ? `${p.count} problems` : "Problem", detail: p.message, events: p.events,
    });
  if (audit.ok)
    for (const a of audit.value.rows)
      add({
        id: `action:${a.id}`, at: a.at, kind: "action", user: a.user, service: name(a.target), tone: ACTION[a.outcome],
        title: actionTitle(a),
        detail: a.outcome === "ok" ? a.reason : [a.detail, a.reason].filter(Boolean).join(" · ") || undefined, // ok: only AWS's request id
      });
  for (const r of gh.runs) {
    const at = Date.parse(r.createdAt);
    const done = r.status === "completed";
    if (at < span.from || at > span.to || isDeployment(r)) continue;
    add({
      id: `ci:${r.id}:${r.attempt}`, at, kind: "ci", service: r.services.length === 1 ? name(r.services[0]) : shortRepo(r), user: r.actor, url: r.url,
      tone: !done ? "info" : r.conclusion === "success" ? "ok" : FAILED_RUN.has(r.conclusion ?? "") ? "bad" : "warn",
      title: `${r.workflow} ${(done ? (r.conclusion ?? "finished") : r.status).replaceAll("_", " ")}`, detail: `${r.sha.slice(0, 7)} · ${r.title}`,
    });
  }
  for (const { service, e } of o.events ? ecs.events : []) {
    const tone = isProblem(e.message) ? "bad" : /completed/i.test(e.message) ? "ok" : "info";
    add({ id: `ecs:${service}:${e.id}`, at: e.at, kind: "ecs", tone, service: name(service), title: eventText(e.message) });
  }

  const notes = [...ecs.notes, ...gh.notes];
  if (!audit.ok) notes.push(`the audit log couldn't be read: ${audit.error}`);
  else if (audit.value.next) notes.push(`only the newest ${MAX_ACTIONS} console actions are listed`);
  // Too many for one answer: CI runs and single ECS events go first, so they never push a deployment out.
  const minor = (i: ActivityItem) => Number(i.kind === "ci" || i.kind === "ecs");
  const sent = items.sort((a, b) => minor(a) - minor(b) || b.at - a.at).slice(0, MAX_ITEMS).sort((a, b) => b.at - a.at);
  return {
    env: env.id, ...span, items: sent, omitted: items.length - sent.length,
    history: ecs.history.map((h) => ({ service: name(h.service), since: h.since })), ...(gh.hint ? { hint: gh.hint } : {}),
    freshness: {
      observedAt: Date.now(), staleAfterMs: 2 * 60_000, source: "ECS, the audit log and GitHub",
      ...(notes.length ? { completeness: "partial", notes } : { completeness: "complete" }),
    },
  };
}

// ---------- releases ----------

const recentOf = (d: Deployment): ReleaseDeploy => ({
  id: d.id, at: d.at, title: deploymentTitle(d), detail: deploymentDetail(d), tone: TONE[d.outcome], ...(d.run ? { url: d.run.url } : {}),
});

// What each environment runs, per app service, in promotion order. A repository adds what the next environment would
// receive; without one the versions still show. A service in one environment shows its recent deployments instead. An
// environment that can't be read is named, so its services don't look absent from it; with none readable this throws.
export async function releases(): Promise<ReleasesView> {
  const envs = await listEnvs();
  const now = Date.now();
  const span = { from: now - 30 * DAY, to: now };
  const read = new Map(await Promise.all(envs.map(async (e) => {
    const [o, cat] = await Promise.all([settle(overview(e.id, { light: true })), settle(catalog(e.id))]);
    const ecs = cat.ok ? await settle(ecsChanges(e, cat.value, span)) : undefined;
    const raw = e.cluster ? await settle(servicesOf(e.cluster, e.region)) : { ok: true as const, value: [] };
    const error = [raw, cat, o].flatMap((r) => (r.ok ? [] : [r.error]))[0];
    return [e.id, { o, cat, ecs, raw: raw.ok ? raw.value : [], error }] as const;
  })));
  // A region whose clusters didn't answer: which environments it has isn't known.
  const unread = [
    ...envs.flatMap((e) => (read.get(e.id)!.error ? [{ label: e.label, error: read.get(e.id)!.error! }] : [])),
    ...unreadRegions().map((x) => ({ label: x.region, error: x.error })),
  ];
  if (unread.length && envs.every((e) => read.get(e.id)!.error)) throw new HttpError(502, unread.map((u) => `${u.label}: ${u.error}`).join("; "));
  const ci = await getCi();
  const workloads = Object.values(consoleConfig().config.workloads ?? {});
  const services = new Map<string, { name: string; repo?: string; migrations: string[] }>();
  for (const e of envs) {
    const c = read.get(e.id)!.cat;
    if (!c.ok) continue;
    for (const m of apps(c.value)) {
      const had = services.get(m.id); // the first environment names it; its repository may only be known in a later one
      if (!m.self && (!had || (m.repo && !had.repo))) services.set(m.id, { name: m.name, repo: m.repo, migrations: m.migrations });
    }
  }
  const out: ReleaseView[] = [];
  for (const [id, svc] of services) {
    const repo = svc.repo;
    const stages = envs.flatMap((e): ReleaseStage[] => {
      const { o, ecs, raw } = read.get(e.id)!;
      const v = o.ok ? o.value.services.find((x) => x.id === id) : undefined;
      if (!v) return [];
      const s = raw.find((x) => x.name === id);
      const live = s?.deployments.find((d) => d.status === "PRIMARY");
      const d = live && ecs?.ok ? ecs.value.deployments.find((x) => x.service === id && x.id === live.id) : undefined;
      const revision = Number(live?.taskDefinition.split(":").pop()) || undefined;
      const tag = s?.taskDef ? parseImageRef(s.taskDef.image).tag : undefined;
      const deployedAt = d?.outcome === "completed" ? d.at : live?.createdAt;
      return [{
        env: e.id, label: e.label, protected: e.protected, sha: v.sha, revision, state: v.state,
        ...(!v.sha && tag ? { tag } : {}), ...(deployedAt ? { deployedAt } : {}),
      }];
    });
    if (!stages.length) continue;
    const steps: ReleaseStep[] = [];
    for (let i = 0; i + 1 < stages.length; i++) {
      const a = stages[i], b = stages[i + 1];
      let step: ReleaseStep;
      if (a.sha && a.sha === b.sha) {
        step = releaseStep(a.env, b.env, { aheadBy: 0, behindBy: 0, commits: [] }, { changed: false });
      } else if (!a.sha || !b.sha) {
        step = releaseStep(a.env, b.env, null, { changed: "unknown", why: "commit unknown (image tag has no git sha)" });
        step.note = "commit unknown (image tag has no git sha)";
      } else if (!repo) {
        step = releaseStep(a.env, b.env, null, { changed: "unknown", why: "no repository connected" });
        step.note = "different commits";
      } else {
        // What `b` would get from `a`: base = b's commit, head = a's (ahead = new to b, behind = only on b).
        try {
          const cmp = (await cached(`cmp:${repo}:${b.sha}:${a.sha}`, 10 * 60_000, () => ci.compare(repo, b.sha!, a.sha!))).value;
          const mig = cmp ? await migrationsChanged(repo, b.sha, a.sha, svc.migrations) : { changed: "unknown" as const, why: "compare failed" };
          step = releaseStep(a.env, b.env, cmp, mig);
        } catch (e) {
          step = releaseStep(a.env, b.env, null, { changed: "unknown", why: compareWhy(e) });
          step.note = `compare failed: ${errText(e)}`;
        }
        step.compareUrl = `https://github.com/${repo}/compare/${b.sha}...${a.sha}`;
      }
      steps.push(step);
    }
    // The same repository also runs outside ECS as a declared workload (console.config.json `workloads`).
    const elsewhere = repo ? workloads.filter((w) => w.repo === repo && !stages.some((s) => s.env === w.env)) : [];
    const where = (w: (typeof workloads)[number]) => (w.env ? (envs.find((e) => e.id === w.env)?.label ?? w.env) : w.name);
    const missing = unread.length ? `${unread.map((u) => u.label).join(", ")} couldn't be read` : undefined;
    const note = elsewhere.length
      ? `ECS: ${stages.map((s) => s.label).join(", ")} only — ` +
        `${[...new Set(elsewhere.map(where))].join(", ")} runs as a declared workload (see the cloud map)`
      : missing ?? (stages.length < 2 ? `runs only in ${stages[0].label}` : undefined);
    const only = stages.length === 1 && !missing ? read.get(stages[0].env)!.ecs : undefined;
    const recent = (only?.ok ? only.value.deployments : []).filter((d) => d.service === id).sort((a, b) => b.at - a.at).slice(0, RECENT);
    out.push({
      service: id, name: svc.name, ...(repo ? { repo } : {}), stages, steps,
      ...(recent.length ? { recent: recent.map(recentOf) } : {}), ...(note ? { note } : {}),
    });
  }
  const notes = [
    ...unread.map((u) => `${u.label} couldn't be read: ${u.error}`),
    ...envs.flatMap((e) => {
      const { error, ecs } = read.get(e.id)!;
      return error || !ecs ? [] : ecs.ok ? ecs.value.notes.map((n) => `${e.label}: ${n}`) : [`deployments of ${e.label} unreadable: ${ecs.error}`];
    }),
  ];
  return {
    items: out.sort((a, b) => a.name.localeCompare(b.name)), unread: unread.map((u) => u.label),
    freshness: {
      observedAt: now, staleAfterMs: 3 * 60_000, source: "ECS and GitHub",
      ...(notes.length ? { completeness: "partial", notes } : { completeness: "complete" }),
    },
  };
}
