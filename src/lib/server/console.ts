// Service layer: discovered resources + live signals → views, guarded actions with audit. Stateless apart from caches,
// the sampler's shared state and the audit/operations/state tables in the console DB. Nothing here names a company,
// cluster or service. Every change goes through the mutation coordinator (./mutations.ts); the pure rules live in
// ../status.ts, ../history.ts and ../overview-rules.ts.
import "server-only";
import { actionSpecs, checkAction, checkPower, parseActionBody, powerSpecs, type ActionContext, type RevisionFact } from "../actions.ts";
import { CONSOLE_WRITES } from "../capability-rules.ts";
import { LIMITS } from "../config.ts";
import { nextSyncDelay, pauseWorthTelling, syncIntervalMs } from "../sync-rules.ts";
import { lastMinutes } from "../metric-window.ts";
import { parseImageRef, placement } from "../discover.ts";
import { ago as ageText, type Freshness } from "../freshness.ts";
import { HISTORY_DAYS, extendSpans, historyOf, rebuild, record, reset as resetHistory, restore, sampleCapMs, sinceIn, uptime, type Span, type Transition } from "../history.ts";
import { arnOf } from "../inventory/arn.ts";
import { keys } from "../inventory/types.ts";
import { alarmSignal, buildIssues, firingAlarms, type AlarmsRead, type FiringAlarm } from "../issues.ts";
import { mutationState } from "../mutation-core.ts";
import { canonicalKey, parseArn } from "../mutation-keys.ts";
import { observe, seenIn, type Alert, type Seen } from "../observation.ts";
import {
  VERIFIED_ACTION, VERIFIED_ACTION_SQL, autoscalingNote, errorSpecs, imageVerdict, joinWarning, lbRollup, migrationsWhy, mutableTag, outsideRange, rateStat, requestFaults,
  samplerStaleness, serviceOfOp, sig3, targetGroupItem, trafficPlan, trafficRates, verificationOf, verifyOutcome, withCapability, type Autoscaling, type ContainerCheck, type RequestFaults,
} from "../overview-rules.ts";
import { revisionDiff } from "../revision-diff.ts";
import { STATE_RANK, cacheState, capacityState, crashed, deriveState, deriveWorkloadState, emptySummary, exitText, parseImage, probeFailing, rdsState, shortfallOf, type Shortfall } from "../status.ts";
import type { Workload } from "../console-config.ts";
import type {
  ActionResult, ActionSpec, AuditEntry, BoxAction, CommitInfo, Derived, EnvInfo, EnvOverview, Fetched, Issue, PropertyGroup, PropertyItem,
  OperationNote, ProbeResult, RawBox, RawCache, RawDb, RawLb, RawRevision, RawService, RawTargetHealth, RawTask, ResourceView, RevisionView, Signals, State, TopoEdge, TopoNode, Trend,
} from "../types.ts";
import { readAudit, recallDesired, rememberDesired } from "./audit.ts";
import { cached, invalidate } from "./cache.ts";
import { BRANCH_RUNS, migrationsChanged, recentRuns } from "./ci.ts";
import { capability } from "./capability.ts";
import { connectionState, generation, onConnectionChange } from "./connection-state.ts";
import { getDb, newId } from "./db.ts";
import { catalog, consoleConfig, envInfo, inRegion, listEnvs, metaOf, servicesAt, unreadRegions, workloadsOf, type Catalog, type ServiceMeta } from "./discovery.ts";
import { HttpError, errText } from "./errors.ts";
import { mutate, onMutation, type MutationActor, type MutationEvent } from "./mutations.ts";
import { markVerified } from "./operations.ts";
import { lastActiveAt, onWake } from "./presence.ts";
import { probe } from "./probes.ts";
import { cloudFor, getCi, homeRegion, type Cloud, type LbConfig, type MetricSpec, type TargetHealthDetail } from "./sources.ts";

// Runs a fetch and keeps its failure as data, so one unreadable source degrades a tile instead of the whole view.
export const settle = async <T,>(p: Promise<T>): Promise<Fetched<T>> => {
  try {
    return { ok: true, value: await p };
  } catch (e) {
    return { ok: false, error: errText(e) };
  }
};

const ago = (ms?: number) => {
  if (!ms) return "—";
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 90) return `${s}s ago`;
  if (s < 5400) return `${Math.round(s / 60)}m ago`;
  if (s < 172800) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
};
// A moment as a property: the browser writes it, in the viewer's own time zone.
const when = (ms?: number): { value: string; at?: number } => (ms ? { value: "", at: ms } : { value: "—" });
function groupBy<T>(list: T[], key: (x: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const x of list) out.set(key(x), [...(out.get(key(x)) ?? []), x]);
  return out;
}
// What a decoration (charts, commit titles) may hold a page up for: later than that it comes with the next poll.
const within = <T,>(ms: number, p: Promise<T>): Promise<T | undefined> => {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<undefined>((done) => (timer = setTimeout(() => done(undefined), ms)));
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
};
const short = (id: string, n = 12) => (id.length > n ? id.slice(0, n) : id);
const log = (level: 40 | 50, msg: string, o: Record<string, unknown> = {}) =>
  (level === 50 ? console.error : console.warn)(JSON.stringify({ level, msg, ...o }));

type View = ResourceView;

// ---------- raw fetches (short TTLs; stale-while-revalidate only where it never feeds a state older than 20 s) ----------
// Each env is read through its own region's Cloud; cache keys carry the region outside home (inRegion).

const at = (env: EnvInfo) => inRegion(env.cluster || `box/${env.host}`, env.region); // a compose env has no cluster
const servicesRaw = (env: EnvInfo) => servicesAt(env.cluster, env.region);
function servicesNow(env: EnvInfo) {
  invalidate(`svc:${inRegion(env.cluster, env.region)}`);
  return servicesRaw(env);
}
const hostsRaw = (env: EnvInfo) =>
  cloudFor(env).then((c) => cached(`hosts:${at(env)}`, 5_000, () => (env.kind === "compose" ? c.instances([env.host!]) : c.hosts(env.cluster)), { staleMs: 12_000 }));
const dbsAll = (env: EnvInfo) => cloudFor(env).then((c) => cached(`dbs:${inRegion("all", env.region)}`, 10_000, () => c.databases(), { staleMs: 30_000 }));
const cachesAll = (env: EnvInfo) => cloudFor(env).then((c) => cached(`caches:${inRegion("all", env.region)}`, 15_000, () => c.caches(), { staleMs: 30_000 }));

// Target health per target group ARN (F58): one read per group, shared by the service tiles and the load balancer.
async function targetHealthOf(env: EnvInfo, arns: string[]): Promise<{ value: TargetHealthDetail[]; at: number }> {
  const c = await cloudFor(env);
  const list = await Promise.all([...new Set(arns)].map((arn) => cached(`tgh:${arn}`, 10_000, async () => (await c.targetHealth([arn]))[0] ?? null, { staleMs: 8_000 })));
  return { value: list.map((r) => r.value).filter((x): x is TargetHealthDetail => !!x), at: Math.min(Date.now(), ...list.map((r) => r.at)) };
}

// Target group → its load balancer (F28: cached 10 min; ARNs don't move).
const tglbOf = (env: EnvInfo, arns: string[]) =>
  cloudFor(env).then((c) => {
    const sorted = [...new Set(arns)].sort();
    return cached(`tglb:${env.region}:${sorted.join(",")}`, 10 * 60_000, () => c.targetGroupLbs(sorted)).then((r) => r.value);
  });

// The load balancer's listeners, rules and target groups, without health (F58: the Cloud caches it 10 min).
const lbConfigOf = (env: EnvInfo, lbArn: string): Promise<{ value: LbConfig; at: number }> =>
  cloudFor(env).then((c) => cached(`lb:${lbArn}`, 15_000, () => c.lbConfig(lbArn), { staleMs: 30_000 }));

// The load balancer an env's card describes: the one in front of the most service target groups.
const primaryLb = (tglb: Record<string, string>, tgs: string[]) => {
  const count = new Map<string, number>();
  for (const tg of tgs) if (Object.hasOwn(tglb, tg) && tglb[tg]) count.set(tglb[tg], (count.get(tglb[tg]) ?? 0) + 1);
  return [...count.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0];
};

// Application Auto Scaling targets of an env's services (CC-20); none when the source can't tell.
async function scalableOf(env: EnvInfo): Promise<Map<string, Autoscaling>> {
  const c = await cloudFor(env);
  const list = (await cached(`scalable:${at(env)}`, 60_000, () => c.scalableTargets(env.cluster))).value;
  return new Map(list.map((t) => [t.service, { min: t.min, max: t.max, policies: t.policies }]));
}

export async function autoscalingOf(env: EnvInfo, service: string): Promise<Autoscaling | undefined> {
  const live = (await servicesRaw(env)).value.find((s) => s.name === service);
  if (live?.scalable) return live.scalable;
  return (await scalableOf(env).catch(() => new Map<string, Autoscaling>())).get(service);
}

// A page asks a health-check URL once and again with its next poll. The background sync asks a failing one twice, and so
// does everyone for a service that wasn't up at the last look, also before a restart: one answer doesn't end an outage.
const askTwice = (env: EnvInfo, id: string, light: boolean) => light || (seen.get(`${env.id}/service:${id}`)?.state ?? "UP") !== "UP";
async function probeFor(env: EnvInfo, m: ServiceMeta, light: boolean) {
  if (!m.healthcheck) return undefined;
  const c = await cloudFor(env);
  if (c.probe) return c.probe(env.cluster, m.id, m.healthcheck);
  return probe(m.healthcheck, askTwice(env, m.id, light));
}

async function commitFor(repo: string | undefined, sha: string | undefined): Promise<CommitInfo | undefined> {
  if (!repo || !sha) return undefined;
  try {
    return (await (await getCi()).commit(repo, sha)) ?? undefined;
  } catch {
    return undefined;
  }
}

async function behindBy(env: EnvInfo, repo: string | undefined, sha: string | undefined) {
  if (!repo || !sha || !env.branch) return undefined;
  try {
    const r = await cached(`behind:${repo}:${sha}:${env.branch}`, 60_000, async () => (await getCi()).compare(repo, sha, env.branch!));
    return r.value?.aheadBy;
  } catch {
    return undefined;
  }
}

// CPU of everything on the cards, memory of the services and connections of the databases, in one GetMetricData call per
// environment. The series ids follow the lists, so the lists are part of the cache key.
function sparkSpecs(env: EnvInfo, services: RawService[], hosts: RawBox[], dbs: RawDb[]): MetricSpec[] {
  const specs: MetricSpec[] = services.flatMap((s, i) => {
    const of = { namespace: "AWS/ECS", dims: { ClusterName: env.cluster, ServiceName: s.name }, stat: "Average" as const };
    return [{ ...of, id: `s${i}`, metric: "CPUUtilization" }, { ...of, id: `m${i}`, metric: "MemoryUtilization" }];
  });
  hosts.forEach((h, i) => specs.push({ id: `h${i}`, namespace: "AWS/EC2", metric: "CPUUtilization", dims: { InstanceId: h.id }, stat: "Average" }));
  dbs.forEach((d, i) => {
    specs.push({ id: `d${i}`, namespace: "AWS/RDS", metric: "CPUUtilization", dims: { DBInstanceIdentifier: d.id }, stat: "Average" });
    specs.push({ id: `c${i}`, namespace: "AWS/RDS", metric: "DatabaseConnections", dims: { DBInstanceIdentifier: d.id }, stat: "Average" });
  });
  return specs;
}
type Series = Record<string, [number, number][]>;
const sparks = (env: EnvInfo, cloud: Cloud, services: RawService[], hosts: RawBox[], dbs: RawDb[]): Promise<Series> => {
  const names = [services.map((x) => x.name), hosts.map((x) => x.id), dbs.map((x) => x.id)].map((l) => l.join(",")).join(";");
  return cached(`spark:${at(env)}:${names}`, 60_000, () => cloud.metrics(sparkSpecs(env, services, hosts, dbs), lastMinutes(60)), { staleMs: CHART_STALE_MS }).then((x) => x.value);
};
// Charts and request rates may be this much older than their minute while a page refreshes them in the background.
const CHART_STALE_MS = 5 * 60_000;

const percent = (v: number) => `${v < 10 ? Number(v.toPrecision(2)) : Math.round(v)}%`;
const memory = (mib: number) => (mib >= 1024 ? `${sig3(mib / 1024)} GiB` : `${mib} MiB`);
const trend = (label: string, points: [number, number][] | undefined, text: (v: number) => string): Trend[] =>
  points?.length ? [{ label, value: text(points[points.length - 1][1]), points: points.map((p) => sig3(p[1])) }] : [];

// The CloudWatch alarms that fire in the environment's region, as CloudWatch lists them.
const alarmsIn = (env: EnvInfo) => cloudFor(env).then((c) => cached(`alarms:${env.region}`, 60_000, () => c.alarmsFiring()));

// What an environment's resources are called by an alarm, kept from its newest look so that an alarm read later, for
// another environment of the region, still finds its resource. `refs`: resource key → inventory references.
interface AlarmScope { accountId?: string; targetGroups: Record<string, string>; refs: Map<string, string[]> }
const firingIn = (env: EnvInfo, scope: AlarmScope, raw: AlarmsRead): FiringAlarm[] =>
  firingAlarms({ region: env.region, accountId: scope.accountId, home: homeRegion(), now: Date.now(), targetGroups: scope.targetGroups, ...raw });
const alarmsOn = (scope: AlarmScope, key: string, list: FiringAlarm[]) => list.filter((a) => a.watches.some((w) => scope.refs.get(key)?.includes(w)));

// ---------- capability and in-process locks on the views ----------

const ecsKey = (env: EnvInfo, service: string) => canonicalKey({ ecsService: { region: env.region, cluster: env.cluster, service } });
// A change to this key is being submitted in this process (the coordinator's mutexes); other processes show via 409.
const held = (key: string) => mutationState().held.has(key);

const capable = (write: string) => (spec: ActionSpec) => {
  const iam = Object.hasOwn(CONSOLE_WRITES, write) ? CONSOLE_WRITES[write] : [];
  return iam.length ? withCapability(spec, capability(iam), iam) : spec;
};

// ---------- views ----------

function probeItems(p: ProbeResult | undefined, none: string): PropertyItem[] {
  if (!p) return [{ label: "Probe", value: none, tone: "muted" }];
  return [
    { label: "Health check URL", value: p.url, href: p.url, mono: true },
    {
      label: "Probe result",
      value: p.pass ? `HTTP ${p.status} in ${p.ms}ms` : `${p.error ?? `HTTP ${p.status}`} (${p.consecutiveFailures} in a row)`,
      tone: p.pass ? "ok" : p.consecutiveFailures >= LIMITS.probeFailuresToFail ? "bad" : "warn",
    },
  ];
}

// A compose env's app (console.config.json `workloads`). Read-only: AWS can't restart a docker compose container.
function workloadView(env: EnvInfo, id: string, w: Workload, d: Derived, p: ProbeResult | undefined, checkedAt: number): View {
  const platform = w.platform ?? "docker compose";
  return {
    key: `service:${id}`, kind: "service", env: env.id, id, name: w.name, subtitle: id, state: d.state, reasons: d.reasons,
    checkedAt, fetchedAt: checkedAt, repo: w.repo, readOnly: true, infra: !w.repo, tabs: ["overview"],
    stats: [{ label: "", value: platform }],
    properties: [
      {
        title: "Workload",
        items: [
          { label: "Platform", value: platform },
          { label: "Host", value: env.host ?? "—", mono: true },
          ...(w.url ? [{ label: "URL", value: w.url, href: w.url, mono: true }] : []),
          { label: "Repository", value: w.repo ?? "not mapped", href: w.repo ? `https://github.com/${w.repo}` : undefined, tone: w.repo ? undefined : ("muted" as const) },
          ...(w.note ? [{ label: "Note", value: w.note }] : []),
          { label: "Declared in", value: `console.config.json · workloads.${id}`, mono: true },
        ],
      },
      { title: "Health", items: probeItems(p, `none (set workloads.${id}.healthcheck to add one)`) },
    ],
    actions: [],
  };
}

function serviceView(env: EnvInfo, svc: Fetched<RawService>, m: ServiceMeta, d: Derived, routes: Catalog["routes"], names: Map<string, string>, extras: {
  checkedAt: number; probe?: Signals["probe"]; targets?: Signals["targets"]; commit?: CommitInfo; behind?: number; trends?: Trend[]; locked: boolean;
  autoscaling?: Autoscaling; shortfallSince?: number; operations?: OperationNote[];
}): View {
  const name = m.id;
  const base = {
    key: `service:${name}`, kind: "service" as const, env: env.id, id: name, name: m.name, state: d.state, reasons: d.reasons,
    checkedAt: extras.checkedAt, fetchedAt: extras.checkedAt, repo: m.repo, readOnly: m.self, infra: m.infra, ...(d.signals ? { signals: d.signals } : {}),
    tabs: [...(["overview", "revisions", "variables", "events"] as const), ...(m.logs ? (["logs"] as const) : []), "metrics"] as ResourceView["tabs"],
  };
  if (!svc.ok) {
    return { ...base, subtitle: name, stats: [], properties: [{ title: "Runtime", items: [{ label: "Error", value: svc.error, tone: "bad" }] }], actions: [] };
  }
  const s = svc.value;
  const td = s.taskDef;
  const img = td ? parseImage(td.image) : undefined;
  const inProgress = s.deployments.some((x) => x.rolloutState === "IN_PROGRESS");
  const ctx: ActionContext = { env: env.id, protected: env.protected, service: name, desired: s.desired, inProgress, isSelf: m.self, locked: extras.locked, liveArn: td?.arn };
  const running = s.tasks.filter((t) => t.desiredStatus === "RUNNING");
  const stopped = s.tasks.filter((t) => t.desiredStatus !== "RUNNING");
  const cap = capacityState({ desired: s.desired, running: s.running, pending: s.pending, rollout: inProgress }, extras.shortfallSince, Date.now(), LIMITS.capacityGraceMs);
  const scaling = extras.autoscaling;
  const probeItem = probeItems(extras.probe, "none (tag console:healthcheck=<url> to add one)");

  const properties: PropertyGroup[] = [
    {
      title: "Runtime",
      items: [
        { label: "Desired count", value: String(s.desired), edit: m.self ? undefined : "desired" },
        { label: "Running / pending", value: `${s.running} / ${s.pending}`, tone: cap.state === "short" ? "bad" : cap.state === "starting" ? "warn" : undefined },
        ...(cap.reason ? [{ label: "Capacity", value: cap.reason, tone: cap.state === "short" ? ("bad" as const) : ("warn" as const) }] : []),
        ...(scaling ? [{ label: "Autoscaling", value: `min ${scaling.min} · max ${scaling.max}${scaling.policies.length ? ` · ${scaling.policies.join(", ")}` : ""}` }] : []),
        { label: "Launch type", value: s.launchType },
        { label: "Cluster", value: s.cluster, mono: true },
        { label: "Service status", value: s.status },
        { label: "Circuit breaker", value: !s.circuitBreaker ? "off" : s.circuitBreakerRollback === false ? "on, no rollback" : "on (auto-rollback)", tone: s.circuitBreaker && s.circuitBreakerRollback !== false ? "ok" : "warn" },
        { label: "Created", ...when(s.createdAt) },
      ],
    },
    {
      title: "Revision",
      items: [
        { label: "Task definition", value: td ? `${td.family}:${td.revision}` : "—", mono: true, edit: m.self ? undefined : "revision" },
        { label: "Image tag", value: img?.tag ?? "—", mono: true, copy: true },
        { label: "Commit", value: img?.sha ? img.sha.slice(0, 7) : "unknown (tag has no git sha)", mono: true, href: extras.commit?.url, tone: img?.sha ? undefined : "warn" },
        ...(extras.commit ? [{ label: "Title", value: extras.commit.title }, { label: "Author", value: extras.commit.author, at: Date.parse(extras.commit.date) }] : []),
        ...(extras.behind !== undefined ? [{ label: "Behind branch", value: extras.behind === 0 ? `up to date with ${env.branch}` : `${extras.behind} commit(s) behind ${env.branch}`, tone: extras.behind === 0 ? ("ok" as const) : ("warn" as const) }] : []),
        { label: "Repository", value: m.repo ? `${m.repo}${m.repoSource === "guess" ? " (matched by name)" : ""}` : "not mapped", href: m.repo ? `https://github.com/${m.repo}` : undefined, tone: m.repo ? undefined : "muted" },
        { label: "Registered", ...when(td?.registeredAt) },
      ],
    },
    {
      title: "Container",
      items: [
        { label: "Main container", value: td?.main || "—", mono: true },
        { label: "CPU units", value: td?.cpu ?? "—" },
        // What the container is killed at: its own limit, else everything the task has.
        td?.memoryLimit ? { label: "Memory (container limit)", value: `${td.memoryLimit} MiB` } : { label: "Memory (task)", value: td?.memory ? `${td.memory} MiB` : "—" },
        ...(td?.memoryReservation ? [{ label: "Memory (reserved)", value: `${td.memoryReservation} MiB` }] : []),
        { label: "Network mode", value: td?.networkMode ?? "—" },
        { label: "Ports", value: td?.ports.join(", ") || "—", mono: true },
        { label: "Health check", value: td?.healthcheck ?? "none", mono: true },
        { label: "Log group", value: m.logs?.map((l) => `${l.group}${l.prefix ? ` · ${l.prefix}*` : ""}`).join(", ") ?? "no awslogs configuration", mono: true, copy: !!m.logs, tone: m.logs ? undefined : "warn" },
        ...((td?.containers.length ?? 0) > 1 ? [{ label: "Sidecars", value: td!.containers.filter((c) => c.name !== td!.main).map((c) => c.name).join(", "), mono: true }] : []),
      ],
    },
    ...(m.proxy && routes.length
      ? [{ title: "Routing", items: routes.map((r) => ({ label: r.host, value: `→ ${names.get(r.service) ?? r.service}${r.port ? ` · :${r.port}` : ""}`, mono: true })) }]
      : []),
    { title: "Health", items: [...probeItem, ...(extras.targets ?? []).map((tg) => targetGroupItem(tg, s.desired))] },
    {
      title: "Tasks",
      items: [
        ...running.map((t) => ({
          label: `Task ${short(t.id)}`,
          value: `${t.lastStatus} · health ${t.hasHealthcheck ? t.health : "n/a"}${t.startedAt ? " · started" : ""}`,
          at: t.startedAt,
          tone: t.lastStatus === "RUNNING" && (t.health === "HEALTHY" || !t.hasHealthcheck) ? ("ok" as const) : ("warn" as const),
        })),
        ...stopped.map((t) => {
          const died = crashed(t);
          const why = [t.stoppedReason ?? "stopped", exitText(t)].filter(Boolean).join(" · ");
          return { label: `Stopped ${short(t.id)}`, value: why, at: t.stoppedAt, tone: died ? ("bad" as const) : ("muted" as const), ...(died && m.logs ? { href: taskLogs(env.id, name, t) } : {}) };
        }),
        ...(s.tasks.length ? [] : [{ label: "Tasks", value: s.running > 0 ? `${s.running} running (details unavailable)` : "none", tone: "muted" as const }]),
      ],
    },
    {
      title: "Deployments",
      items: s.deployments.map((x) => ({
        label: `${x.status.toLowerCase()} ${short(x.id.replace("ecs-svc/", ""), 10)}`,
        value: `${x.rolloutState ?? "—"} · rev ${x.taskDefinition.split(":").pop()} · ${x.running}/${x.desired} running${x.pending ? ` · ${x.pending} pending` : ""}${x.failedTasks ? ` · ${x.failedTasks} failed to start` : ""}${x.rolloutReason ? ` · ${x.rolloutReason}` : ""} · began`,
        at: x.createdAt,
        tone: x.rolloutState === "FAILED" || x.failedTasks ? ("bad" as const) : x.rolloutState === "IN_PROGRESS" ? ("warn" as const) : undefined,
      })),
    },
  ];

  // Autoscaling overrides counts outside its range (CC-20): Stop (0) and Start (the remembered count) say so.
  const scaled = (spec: ActionSpec): ActionSpec =>
    scaling && spec.enabled && ((spec.name === "stop" && outsideRange(scaling, 0)) || spec.name === "start") ? { ...spec, warning: joinWarning(spec.warning, autoscalingNote(scaling)) } : spec;

  return {
    ...base,
    subtitle: name,
    sha: img?.sha,
    commit: extras.commit,
    behindBy: extras.behind,
    stats: [
      { label: "tasks", value: `${s.running}/${s.desired}` },
      { label: "rev", value: td ? String(td.revision) : "—" },
    ],
    ...(extras.trends?.length ? { trends: extras.trends } : {}),
    ...liveSince(s),
    properties,
    capacity: { desired: s.desired, running: s.running, pending: s.pending, ...(extras.shortfallSince !== undefined ? { shortfallSince: extras.shortfallSince } : {}) },
    ...(scaling ? { autoscaling: scaling } : {}),
    ...(extras.operations?.length ? { operations: extras.operations } : {}),
    actions: m.self ? [] : actionSpecs(ctx).map((a) => scaled(capable(`ecs.${a.name}`)(a))),
  };
}

// The logs of a task that died: its last minutes.
function taskLogs(env: string, service: string, t: RawTask): string {
  const end = t.stoppedAt ?? Date.now();
  const iso = (ms: number) => new Date(ms).toISOString();
  return `/logs?${new URLSearchParams({ env, service, q: `task:${t.id}`, from: iso(end - 10 * 60_000), to: iso(end + 60_000) })}`;
}

// What ECS itself says about how long this has been running, which the console's own watching can't tell.
function liveSince(s: RawService): Pick<View, "deployedAt" | "runningSince"> {
  const d = s.deployments.find((x) => x.status === "PRIMARY");
  const deployedAt = d && (d.rolloutState === "COMPLETED" ? d.updatedAt : d.rolloutState ? undefined : d.createdAt); // not while it rolls out
  const started = s.tasks.flatMap((t) => (t.lastStatus === "RUNNING" && t.startedAt ? [t.startedAt] : []));
  return { ...(deployedAt ? { deployedAt } : {}), ...(started.length ? { runningSince: Math.min(...started) } : {}) };
}

// What runs on a host. Compose: every declared workload. ECS: placement() of the env's tasks — tasks whose host wasn't
// read are `unknown` (any host may have them) and their services `maybe` here: never shown as absent.
interface OnHost { services: string[]; maybe: string[]; running: number; starting: number; unknown: number }

function hostView(env: EnvInfo, h: RawBox, checkedAt: number, on: OnHost, trends: Trend[]): View {
  const placed = on.services.length;
  const compose = env.kind === "compose"; // the box runs docker compose: no ECS agent, no container instance
  // shutting-down is deliberate (a terminate), not an outage: no "down" alert while a console-created host goes away.
  const map: Record<string, State> = { running: "UP", stopped: "STOPPED", pending: "DEPLOYING", stopping: "DEPLOYING", "shutting-down": "STOPPED" };
  const state = h.state === "running" && h.agentConnected === false ? "DEGRADED" : (map[h.state] ?? "DOWN");
  return {
    key: `box:${h.id}`, kind: "box", env: env.id, id: h.id, name: h.tags.Name ?? h.id, checkedAt, fetchedAt: checkedAt,
    tabs: compose ? ["overview", "metrics"] : ["overview", "containers", "metrics"],
    subtitle: `${h.id} · ${h.type}`,
    state,
    reasons: [state === "DEPLOYING" ? `${h.state}…` : state === "DEGRADED" ? "ECS agent disconnected — tasks can't be placed" : `instance ${h.state}`],
    stats: [
      { label: "", value: h.type },
      compose
        ? { label: placed === 1 ? "container" : "containers", value: String(placed) }
        : { label: on.running === 1 && !on.unknown ? "task" : "tasks", value: on.unknown ? (on.running ? `${on.running}+` : "?") : String(on.running) },
      { label: "up", value: h.state === "running" ? ago(h.launchedAt).replace(" ago", "") : "—" },
    ],
    placed: on.services,
    ...(on.maybe.length ? { maybePlaced: on.maybe } : {}),
    ...(trends.length ? { trends } : {}),
    properties: [
      {
        title: "Instance",
        items: [
          { label: "Power", value: h.state, edit: "power", tone: h.state === "running" ? "ok" : "warn" },
          { label: "Instance id", value: h.id, mono: true, copy: true },
          { label: "Type", value: h.type },
          { label: "Availability zone", value: h.az ?? "—" },
          { label: "Platform", value: h.platform ?? "—" },
          { label: "Private IP", value: h.privateIp ?? "—", mono: true },
          { label: "Public IP", value: h.publicIp ?? "—", mono: true },
          { label: "Running since", ...when(h.state === "running" ? h.launchedAt : undefined) },
          ...(h.asg ? [{ label: "Auto Scaling group", value: h.asg, mono: true }] : []),
        ],
      },
      compose
        ? { title: "Docker compose", items: [{ label: "Workloads declared", value: String(placed) }] }
        : { title: "Capacity", items: [{ label: "ECS cluster", value: env.cluster, mono: true }, { label: "Services placed", value: `${placed}${on.maybe.length ? ` (+${on.maybe.length} unknown)` : ""}` }, { label: "Tasks running", value: `${on.running}${on.unknown ? " known" : ""}${on.starting ? ` · ${on.starting} starting` : ""}` }, ...(on.unknown ? [{ label: "Placement", value: `${on.unknown} task${on.unknown === 1 ? "" : "s"} not read — may run here`, tone: "warn" as const }] : []), { label: "ECS agent", value: h.agentConnected === false ? "disconnected" : "connected", tone: h.agentConnected === false ? "bad" : "ok" }] },
    ],
    actions: powerSpecs({ kind: "host", state: h.state, protected: env.protected, asg: h.asg }).map(capable("host.power")),
  };
}

const ENGINE: Record<string, string> = { postgres: "PostgreSQL", "aurora-postgresql": "Aurora PostgreSQL", mysql: "MySQL", "aurora-mysql": "Aurora MySQL", mariadb: "MariaDB", "sqlserver-se": "SQL Server", oracle: "Oracle" };
const ENGINE_SHORT: Record<string, string> = { postgres: "Postgres", "aurora-postgresql": "Aurora Postgres", mysql: "MySQL", "aurora-mysql": "Aurora MySQL", mariadb: "MariaDB", "sqlserver-se": "SQL Server", oracle: "Oracle" };

function dbView(env: EnvInfo, d: RawDb, checkedAt: number, trends: Trend[]): View {
  const { state, reasons } = rdsState(d.status);
  return {
    key: `database:${d.id}`, kind: "database", env: env.id, id: d.id, name: ENGINE[d.engine] ?? d.engine, subtitle: d.id, state, reasons, checkedAt, fetchedAt: checkedAt,
    // Cards print "<value> <label>": "Postgres 17.6 · db.r6g.large · 100 GiB disk" (F39); RDS storage is in GiB (F70).
    stats: [{ label: d.engineVersion, value: ENGINE_SHORT[d.engine] ?? d.engine }, { label: "", value: d.instanceClass }, ...(d.aurora ? [] : [{ label: "disk", value: `${d.storageGb} GiB` }])],
    ...(trends.length ? { trends } : {}),
    properties: [
      {
        title: "Database",
        items: [
          { label: "Status", value: d.status, tone: state === "UP" ? "ok" : "warn", edit: "power" },
          { label: "Identifier", value: d.id, mono: true, copy: true },
          { label: "Engine", value: `${d.engine} ${d.engineVersion}` },
          { label: "Instance class", value: d.instanceClass },
          ...(d.aurora ? [] : [{ label: "Storage", value: `${d.storageGb} GiB` }]), // Aurora's volume is the cluster's and grows by itself
          { label: "Multi-AZ", value: d.multiAz ? "yes" : "no" },
          { label: "Endpoint", value: d.endpoint ? `${d.endpoint}${d.port ? `:${d.port}` : ""}` : "—", mono: true, copy: true },
          ...(d.aurora ? [{ label: "Aurora cluster", value: d.aurora, mono: true }] : []),
        ],
      },
    ],
    actions: powerSpecs({ kind: "database", state: d.status, protected: env.protected, aurora: d.aurora }).map(capable("db.power")),
    tabs: ["overview", "metrics"],
  };
}

function cacheView(env: EnvInfo, c: RawCache, checkedAt: number): View {
  const { state, reasons } = cacheState(c.status);
  const engine = c.engine === "valkey" ? "Valkey" : c.engine === "memcached" ? "Memcached" : "Redis";
  return {
    key: `cache:${c.id}`, kind: "cache", env: env.id, id: c.id, name: engine, subtitle: c.id, state, checkedAt, fetchedAt: checkedAt, readOnly: true, tabs: ["overview", "metrics"],
    reasons,
    stats: [
      ...(c.engineVersion ? [{ label: c.engineVersion, value: engine }] : []),
      { label: "", value: c.nodeType ?? "—" },
      { label: c.nodes === 1 ? "node" : "nodes", value: String(c.nodes) },
    ],
    properties: [{ title: "Cache", items: [
      { label: "Status", value: c.status, tone: state === "UP" ? "ok" : "warn" },
      { label: "Id", value: c.id, mono: true, copy: true },
      { label: "Engine", value: `${c.engine} ${c.engineVersion ?? ""}`.trim() },
      { label: "Node type", value: c.nodeType ?? "—" },
      { label: "Nodes", value: String(c.nodes) },
      { label: "Endpoint", value: c.endpoint ? `${c.endpoint}${c.port ? `:${c.port}` : ""}` : "—", mono: true, copy: !!c.endpoint },
    ] }],
    actions: [],
  };
}

interface LbState {
  state: State;
  reasons: string[];
  internet: boolean;
}

// One card per environment: the primary load balancer, with every service target group's health (F01).
function lbView(env: EnvInfo, lb: RawLb, state: LbState, svcByTg: Map<string, string>, names: Map<string, string>, health: Map<string, RawTargetHealth>, desiredByTg: Map<string, number>, perMin: number | undefined, checkedAt: number, others: number): View {
  const svcName = (tg?: string) => (tg ? (names.get(svcByTg.get(tg) ?? "") ?? svcByTg.get(tg) ?? tg.split("/")[1]) : "");
  const targets = lb.targetGroups.flatMap((g) => g.targets.map((t) => ({ g, t })));
  // Targets draining from a stopped service's group are leaving: the group reads as idle (as in tgInputs).
  const counts = (g: RawLb["targetGroups"][number]) => {
    const h = health.get(g.arn);
    const c = h
      ? { healthy: h.healthy, total: h.healthy + h.unhealthy + (h.initial ?? 0) + (h.draining ?? 0), draining: h.draining ?? 0 }
      : { healthy: g.targets.filter((t) => t.state === "healthy").length, total: g.targets.length, draining: g.targets.filter((t) => t.state === "draining").length };
    return desiredByTg.get(g.arn) === 0 && c.total === c.draining ? { healthy: 0, total: 0, draining: c.draining } : c;
  };
  const all = lb.targetGroups.map(counts).reduce((a, c) => ({ healthy: a.healthy + c.healthy, total: a.total + c.total }), { healthy: 0, total: 0 });
  const ruleCount = lb.listeners.reduce((a, l) => a + l.rules.length, 0);
  const traffic = perMin !== undefined ? rateStat(perMin) : undefined;
  return {
    key: "loadbalancer:alb", kind: "loadbalancer", env: env.id, id: "alb", name: "Load balancer", subtitle: lb.name, state: state.state, reasons: state.reasons, checkedAt, fetchedAt: checkedAt,
    readOnly: true, tabs: ["overview", "metrics"], actions: [],
    stats: [
      { label: "healthy targets", value: `${all.healthy}/${all.total}` },
      { label: ruleCount === 1 ? "rule" : "rules", value: String(ruleCount) },
      ...(traffic ? [traffic] : []),
    ],
    properties: [
      {
        title: "Load balancer",
        items: [
          { label: "State", value: lb.state, tone: lb.state === "active" ? "ok" : "warn" },
          { label: "Name", value: lb.name, mono: true },
          { label: "DNS name", value: lb.dns, mono: true, copy: true },
          { label: "Scheme / type", value: `${lb.scheme} · ${lb.type}` },
          { label: "Availability zones", value: lb.azs.join(", ") || "—" },
          { label: "Created", ...when(lb.createdAt) },
          ...(others ? [{ label: "Other load balancers", value: `${others} more in front of this environment's services (traffic totals include them)`, tone: "muted" as const }] : []),
        ],
      },
      {
        title: "Routing (listener rules, in priority order)",
        items: lb.listeners.flatMap((l) =>
          l.rules.map((r) => {
            const match = [...r.hosts.map((h) => `host ${h}`), ...r.paths.map((p) => `path ${p}`)].join(" + ") || "everything else";
            const to = r.action.includes("forward") ? `→ ${svcName(r.targetGroupArn)}${r.action.startsWith("authenticate") ? " (sign-in first)" : ""}` : r.action === "redirect" ? "→ redirect (HTTPS)" : r.action === "fixed-response" ? "→ fixed response" : `→ ${r.action}`;
            return { label: `${l.protocol} :${l.port} · ${r.priority === "default" ? "default" : `#${r.priority}`}`, value: `${match} ${to}`, mono: true };
          }),
        ),
      },
      {
        title: "Target groups",
        items: lb.targetGroups.map((g): PropertyItem => {
          const c = counts(g);
          const idle = c.total === 0 && desiredByTg.get(g.arn) === 0;
          return {
            label: `${g.name} → ${svcName(g.arn)}`,
            value: `${idle ? "no targets (service stopped)" : `${c.healthy}/${c.total} healthy`} · checks ${g.protocol ?? "HTTP"} ${g.healthPath ?? "/"} every ${g.healthInterval ?? "?"}s · ${g.healthyThreshold ?? "?"} up / ${g.unhealthyThreshold ?? "?"} down · expects ${g.matcher ?? "200"}`,
            tone: idle ? "muted" : c.total && c.healthy === c.total ? "ok" : "bad",
          };
        }),
      },
      {
        title: "Targets",
        items: targets.length
          ? targets.map(({ g, t }) => ({
              label: `${svcName(g.arn)} · ${t.id}${t.port ? `:${t.port}` : ""}${t.az ? ` (${t.az})` : ""}`,
              value: t.state === "healthy" ? "healthy" : `${t.state}${t.reason ? ` — ${t.reason}` : ""}${t.description ? `: ${t.description}` : ""}`,
              tone: t.state === "healthy" ? ("ok" as const) : t.state === "initial" || t.state === "draining" ? ("warn" as const) : ("bad" as const),
            }))
          : lb.targetGroups.map((g): PropertyItem => {
              const h = health.get(g.arn);
              const c = counts(g);
              const idle = c.total === 0 && desiredByTg.get(g.arn) === 0;
              return {
                label: svcName(g.arn),
                value: idle ? "no targets (service stopped)" : h ? `${h.healthy} healthy · ${h.unhealthy} unhealthy${h.initial ? ` · ${h.initial} registering` : ""}${h.draining ? ` · ${h.draining} draining` : ""}${h.reasons.length ? ` (${h.reasons.join(", ")})` : ""}` : "health unknown",
                tone: idle ? "muted" : h && h.unhealthy === 0 && h.healthy > 0 ? "ok" : "bad",
              };
            }),
      },
    ],
  };
}

// Topology: discovered resources + declared externals + the load balancer; edges from discovery (inferred + declared).
function topology(cat: Catalog | undefined, services: ResourceView[], infra: ResourceView[], lb: LbState | null, rates: Rates | undefined) {
  const nodes: TopoNode[] = [];
  const has = new Set<string>();
  const add = (n: TopoNode) => {
    nodes.push(n);
    has.add(n.id);
  };
  for (const x of cat?.externals ?? []) add(x);
  if (lb) add({ id: "lb:alb", label: "Load balancer", sub: "ALB", kind: "loadbalancer", lane: 1, state: lb.state, note: lb.reasons.join(" · "), resourceKey: infra.some((r) => r.key === "loadbalancer:alb") ? "loadbalancer:alb" : undefined });
  for (const r of services) {
    const m = cat?.meta.get(r.id);
    const lane = cat?.ingress === r.key ? 1 : (m?.infra ?? r.infra) && /redis|valkey|memcache|postgres|mysql|mongo/i.test(r.id) ? 3 : 2;
    add({ id: r.key, label: r.name, sub: r.id, kind: r.kind, lane, state: r.state, resourceKey: r.key });
  }
  for (const r of infra) if (r.kind !== "box" && r.kind !== "loadbalancer") add({ id: r.key, label: r.name, sub: r.subtitle, kind: r.kind, lane: 3, state: r.state, resourceKey: r.key });
  const edges: TopoEdge[] = (cat?.edges ?? []).filter((e) => has.has(e.from) && has.has(e.to));
  // Something must reach the entry point: an internet-facing ALB gets an "Internet" source unless one was declared.
  const entry = lb ? "lb:alb" : cat?.ingress;
  if (entry && has.has(entry) && !edges.some((e) => e.to === entry) && (lb?.internet ?? true)) {
    add({ id: "ext:internet", label: "Internet", sub: "public traffic", kind: "external", lane: 0, note: "Public traffic reaching the environment's entry point." });
    edges.push({ id: `ext:internet>${entry}`, from: "ext:internet", to: entry, label: "HTTPS", kind: "http", source: lb ? "internet-facing load balancer" : "reverse proxy" });
  }
  for (const e of edges) {
    const svc = e.from === "lb:alb" && e.to.startsWith("service:") ? e.to.slice("service:".length) : undefined;
    const perMin = svc !== undefined ? (rates && Object.hasOwn(rates.services, svc) ? rates.services[svc] : undefined) : e.to === "lb:alb" ? rates?.total : undefined;
    if (rates && perMin !== undefined) e.rate = { value: sig3(perMin), unit: "req/min", from: rates.from, to: rates.to };
  }
  return { nodes, edges };
}

export interface OverviewOptions {
  light?: boolean; // states and failing requests only: no charts, commits, compare, autoscaling or operations (the background sampler)
}

// ---------- shared state (globalThis: the sampler runs in the instrumentation bundle, routes in another) ----------

type Transition0 = { env: EnvInfo; r: ResourceView; previous: State; alert?: Alert };
// An action as notify.ts and the live event stream see it; fired from onMutation for every mutate() caller.
type ActionEvent = {
  env: Pick<EnvInfo, "id" | "label" | "protected"> & { region?: string };
  target: string; action: string; user: string; reason?: string; result: "ok" | "error"; detail?: string;
  operationId?: string; outcome?: MutationEvent["state"];
};
interface SamplerState {
  startedAt: number;
  running: boolean;
  lastTickAt?: number;
  lastTickMs?: number;
  prunedAt?: number;
  timer?: ReturnType<typeof setTimeout>;
  nextAt?: number; // when the next background sync is due; undefined = paused until someone uses the console
  failed?: number; // syncs in a row with a part that couldn't be read
  pausedAt?: number; // the last sync before the pause it is in
  lastPause?: { from: number; to: number }; // the last time nothing was watched for longer than usual, and no alert sent
  pending?: number; // changes still waiting to be verified after the last tick
  current?: Promise<void>; // the tick in progress, for syncNow() to join
  tickNow?: () => Promise<void>;
}
interface Shared {
  latest: Map<string, EnvOverview>; // env → its newest look, whoever made it: the page, an agent or the sampler
  transitions: ((t: Transition0) => void)[];
  actions: ((e: ActionEvent) => void)[];
  sampled?: Map<string, number>; // env → when that look began
  seen?: Map<string, Seen>; // "<env>/<key>" → the last state that counted, for transitions and alerts
  alarmsRead?: Map<string, { value: AlarmsRead; at: number }>; // region → the alarms that fire, as last read
  alarmScopes?: Map<string, AlarmScope>; // env → what they are matched with
  traffic?: Map<string, TrafficRead>; // env → the request counts CloudWatch last answered with
  spans?: Map<string, Span[]>; // env → when it was watched (persisted, for uptime after a restart)
  spansSaved?: Map<string, number>; // env → when those were last written
  short?: Map<string, Shortfall>; // "<env>/<service>" → running < desired without a rollout, since its first sight
  starts?: Map<string, number>; // "<env>/<key>" → first sight of a stopped service asked to run again, until it is up
  restoring?: Map<string, Promise<void>>; // env → its state history restored from the console DB (once per process)
  bridged?: boolean;
  sampler?: SamplerState;
}
const fresh = (): Shared => ({ latest: new Map(), transitions: [], actions: [] });
const shared: Shared = ((globalThis as { __consoleShared?: Shared }).__consoleShared ??= fresh());
const latest = shared.latest;
const sampled = (shared.sampled ??= new Map());
const seen: Map<string, Seen> = (shared.seen ??= new Map());
const alarmsRead: NonNullable<Shared["alarmsRead"]> = (shared.alarmsRead ??= new Map());
const alarmScopes: Map<string, AlarmScope> = (shared.alarmScopes ??= new Map());
const trafficRead: Map<string, TrafficRead> = (shared.traffic ??= new Map());
const spans = (shared.spans ??= new Map());
const spansSaved = (shared.spansSaved ??= new Map());
const shortfalls: Map<string, Shortfall> = (shared.short ??= new Map());
const starts: Map<string, number> = (shared.starts ??= new Map());
const restoring = (shared.restoring ??= new Map());
// A new AWS connection: the overviews, observed spans, shortfalls and state histories in memory describe the previous
// one. History is restored again from the console DB, where connection.ts has forgotten the previous account's rows.
onConnectionChange("console", () => {
  for (const m of [latest, sampled, seen, alarmsRead, alarmScopes, trafficRead, spans, spansSaved, shortfalls, starts, restoring]) m.clear();
  resetHistory();
});
export const latestOverview = (env: string) => latest.get(env);
// The last state a resource was known to be in, through reads that fail; undefined: not watched (any more).
export const knownState = (env: string, key: string): State | undefined => {
  const s = seen.get(`${env}/${key}`);
  return s?.state === "UNKNOWN" ? s.before : s?.state;
};
// Subscribers get an unsubscribe function (the live event stream subscribes per connection). Removal replaces the
// array, so a broadcast already iterating the old one is never disturbed.
export const onTransition = (f: (t: Transition0) => void) => {
  shared.transitions.push(f);
  return () => void (shared.transitions = shared.transitions.filter((x) => x !== f));
};
export const onAction = (f: (e: ActionEvent) => void) => {
  shared.actions.push(f);
  return () => void (shared.actions = shared.actions.filter((x) => x !== f));
};

// Every finished mutation (console actions, provisioning, variables, map actions, CI re-runs …) reaches the action
// listeners once per process, whichever bundle loaded this module first. Integration saves and tickets (R10) are
// audited and recorded as operations but never posted to integrations as actions.
if (!shared.bridged) {
  shared.bridged = true;
  onMutation((e) => {
    if (/^(integration|ticket)\./.test(e.action)) return;
    const ev: ActionEvent = {
      env: { id: e.env?.id ?? "", label: e.env?.label ?? e.env?.id ?? "", protected: e.env?.protected ?? false, region: e.env?.region },
      target: e.target, action: e.action, user: e.actor.display, reason: e.reason, result: e.state === "succeeded" ? "ok" : "error", detail: e.detail,
      operationId: e.operationId, outcome: e.state,
    };
    for (const f of shared.actions) {
      try {
        f(ev);
      } catch {
        // listeners never break a change
      }
    }
  });
}

// When a service's shortfall began, from one look to the next.
function shortfallSince(env: EnvInfo, s: RawService, seenAt: number): number | undefined {
  const k = `${env.id}/${s.name}`;
  const now = shortfallOf(shortfalls.get(k), s, seenAt, sampleCapMs());
  if (now) shortfalls.set(k, now);
  else shortfalls.delete(k);
  return now?.since;
}

// When a service that was stopped was first seen asked to run again, until it has been up: its start is no outage.
function startedAt(env: EnvInfo, s: RawService, seenAt: number): number | undefined {
  const k = `${env.id}/service:${s.name}`;
  if (s.desired === 0) return void starts.delete(k);
  if (seen.get(k)?.state === "STOPPED" && !starts.has(k)) starts.set(k, seenAt);
  return starts.get(k);
}

// ---------- one published look per environment ----------

// Everyone who reads an environment ends here, so the header, the pages, uptime and the alerts are made from the same
// look. Nothing in here waits, so two reads that finish together can't both report the same change. A look that began
// before the published one is dropped: it knows less, and would tell the story backwards.
function publish(env: EnvInfo, o: EnvOverview, at: number, extra: { idle: ReadonlySet<string>; alarms?: { value: AlarmsRead; at: number }; scope: AlarmScope; traffic?: TrafficRead }) {
  if (at <= (sampled.get(env.id) ?? 0)) return;
  latest.set(env.id, o);
  sampled.set(env.id, at);
  // What couldn't be read keeps its last answer: a problem isn't over because the console can't look.
  if (extra.alarms && extra.alarms.at >= (alarmsRead.get(env.region)?.at ?? 0)) alarmsRead.set(env.region, extra.alarms);
  alarmScopes.set(env.id, extra.scope);
  if (extra.traffic) trafficRead.set(env.id, extra.traffic);
  watched(env.id, at);
  const views = [...o.services, ...o.infra].filter((r) => r.id !== "?"); // "?" stands for a list that couldn't be read
  for (const r of views) {
    const k = `${env.id}/${r.key}`;
    const change = record(k, r.state, at, !extra.idle.has(r.key));
    if (change) keepState(env.id, r.key, r.state, at, change.exact, !extra.idle.has(r.key));
    const { next, previous, alert } = observe(seen.get(k), r.state, at);
    seen.set(k, next);
    if (previous === undefined) continue;
    for (const f of shared.transitions) {
      try {
        f({ env, r, previous, ...(alert ? { alert } : {}) });
      } catch {
        // listeners never break a read
      }
    }
  }
  // What is no longer there has nothing left to recover from. After a partial read, absence proves nothing: that time is
  // unknown in its history, not a continuation of the last state.
  const here = new Set(views.map((r) => `${env.id}/${r.key}`));
  for (const k of seen.keys()) {
    if (!k.startsWith(`${env.id}/`) || here.has(k)) continue;
    if (o.freshness?.completeness === "complete") seen.delete(k);
    else {
      const change = record(k, "UNKNOWN", at);
      if (change) keepState(env.id, k.slice(env.id.length + 1), "UNKNOWN", at, change.exact, true);
    }
  }
}

// A change of state is persisted, so uptime, "since" and an open incident survive a restart. exact: the console watched
// it happen; serving: false while a deployment leaves nothing running.
function keepState(env: string, key: string, state: State, at: number, exact: boolean, serving: boolean) {
  void getDb()
    .then((db) => db.run("INSERT INTO state_changes (id, env, rkey, state, at, exact, serving) VALUES (?, ?, ?, ?, ?, ?, ?)", [newId(), env, key, state, at, Number(exact), Number(serving)]))
    .catch((e) => log(40, "state history: could not persist a transition", { env, key, err: errText(e) }));
}

// ---------- operations shown on the service cards (accepted → verified) ----------

interface OpRow {
  id: string;
  action: string;
  actor: string;
  env: string | null;
  region: string | null;
  targets: string;
  params: string | null;
  result?: string | null;
  state: string;
  verify: string | null;
  error: string | null;
  created_at: number;
}

const parseJson = <T,>(s: string | null | undefined): T | undefined => {
  try {
    return s ? (JSON.parse(s) as T) : undefined;
  } catch {
    return undefined;
  }
};

// ECS operations on this env's services in the last 15 minutes, newest first, by service name.
async function recentOperations(env: EnvInfo, now: number): Promise<Map<string, OperationNote[]>> {
  const rows = await (await getDb()).all<OpRow>(
    `SELECT id, action, actor, env, region, targets, params, state, verify, error, created_at FROM operations WHERE state IN ('succeeded', 'outcome_unknown') AND created_at > ? AND region = ? AND ${VERIFIED_ACTION_SQL} ORDER BY created_at DESC LIMIT 100`,
    [Math.max(now - 15 * 60_000, connectionState().scope?.since ?? 0), env.region], // the current account's only
  );
  const out = new Map<string, OperationNote[]>();
  for (const r of rows) {
    if (!VERIFIED_ACTION.test(r.action)) continue;
    if (r.action === "env.update" && r.env !== env.id) continue; // made in another environment that shares the secret
    const s = serviceOfOp(r.action, parseJson(r.targets), env.cluster);
    if (!s || s.region !== env.region || s.cluster !== env.cluster) continue;
    const list = out.get(s.service) ?? [];
    list.push({
      id: r.id, action: r.action, actor: r.actor, at: Number(r.created_at),
      verification: r.state === "outcome_unknown" ? "unknown" : verificationOf(r.verify),
      ...(r.state === "outcome_unknown" || r.verify === "failed" ? { detail: r.error ?? undefined } : {}),
    });
    out.set(s.service, list);
  }
  return out;
}

// The recent ECS operations on one service (services.get for agents: "accepted" until the sampler verifies them).
export async function operationsFor(env: EnvInfo, service: string): Promise<OperationNote[]> {
  return (await recentOperations(env, Date.now())).get(service) ?? [];
}

// ---------- overview ----------

export async function overview(envId: string, opts: OverviewOptions = {}): Promise<EnvOverview> {
  const born = generation();
  const now = Date.now();
  const env = await envInfo(envId);
  const cloud = await cloudFor(env);
  const ec2 = env.kind === "ec2" || env.kind === "mixed";
  const compose = env.kind === "compose"; // no ECS services: its apps are config workloads on one EC2 box
  const boxed = ec2 || compose;
  await restoreEnv(env); // what an earlier process wrote comes first: this look is compared with it
  // Independent reads go out together; the databases and caches wait only for the catalog that says whether there are any.
  const catP = settle(catalog(env.id));
  const ofCatalog = <T,>(some: (c: Catalog) => unknown[], read: () => Promise<T>) => catP.then((c) => (c.ok && some(c.value).length ? settle(read()) : undefined));
  const [catR, svcsR, hostsR, dbsR, cachesR, alarmsR, scalR, opsR] = await Promise.all([
    catP,
    settle(servicesRaw(env)),
    boxed ? settle(hostsRaw(env)) : undefined,
    ofCatalog((c) => c.databases, () => dbsAll(env)),
    ofCatalog((c) => c.caches, () => cachesAll(env)),
    settle(alarmsIn(env)),
    opts.light ? undefined : settle(scalableOf(env)),
    opts.light ? undefined : settle(recentOperations(env, now)),
  ]);
  const cat = catR.ok ? catR.value : undefined;
  const svcAll = svcsR.ok ? svcsR.value.value : [];
  const svcAt = svcsR.ok ? svcsR.value.at : now;
  const metas = new Map(await Promise.all(svcAll.map(async (s) => [s.name, await metaOf(env, s)] as const)));
  const svcList = svcAll.filter((s) => !metas.get(s.name)?.hidden);
  const hosts = hostsR?.ok ? hostsR.value.value : [];
  const dbIds = new Set(cat?.databases.map((d) => d.id) ?? []);
  const dbs = dbsR?.ok ? dbsR.value.value.filter((d) => dbIds.has(d.id)) : (cat?.databases ?? []);
  const cacheIds = new Set(cat?.caches.map((c) => c.id) ?? []);
  const caches = cachesR?.ok ? cachesR.value.value.filter((c) => cacheIds.has(c.id)) : (cat?.caches ?? []);
  const names = new Map([...metas.values()].map((m) => [m.id, m.name]));
  const notes: string[] = [];
  for (const [what, r] of [["catalog", catR], ["hosts", hostsR], ["databases", dbsR], ["caches", cachesR], ["alarms", alarmsR]] as const) if (r && !r.ok) notes.push(`${what}: ${r.error}`);

  // Services on EC2 capacity are "parked", not down, when the capacity itself is off, and starting when all of it has only
  // just started: the host that has run longest speaks for them.
  const oldest = hosts.filter((h) => h.state === "running").sort((a, b) => (a.launchedAt ?? 0) - (b.launchedAt ?? 0))[0];
  const box: Fetched<RawBox | null> | undefined = !boxed || !hostsR ? undefined : !hostsR.ok ? hostsR : { ok: true, value: oldest ?? hosts[0] ?? null };

  // The rest needs the services and nothing else, so it all starts now: target health once per target group, for the
  // tiles and the load balancer; the health checks; the load balancers and what they counted; the charts.
  const tgs = [...new Set(svcList.flatMap((s) => s.targetGroupArns))];
  const thP = tgs.length ? settle(targetHealthOf(env, tgs)) : Promise.resolve(undefined);
  const probes = svcList.map((s) => settle(probeFor(env, metas.get(s.name)!, !!opts.light)));
  const tglbP = tgs.length ? settle(tglbOf(env, tgs)) : Promise.resolve(undefined);
  const trafficP = tglbP.then((r): Promise<Fetched<TrafficRead>> => settle(!r ? Promise.resolve({ at: now }) : r.ok ? traffic(env, cloud, svcList, r.value, !!opts.light) : Promise.reject(new Error(r.error))));
  const lbP = tglbP.then(async (r) => {
    const arn = r?.ok ? primaryLb(r.value, tgs) : undefined;
    return arn ? { arn, cfg: await settle(lbConfigOf(env, arn)) } : undefined;
  });
  const sparkP = opts.light ? Promise.resolve(undefined) : settle(sparks(env, cloud, svcList, hosts, dbs));

  const th = await thP;
  const healthByTg = new Map((th?.ok ? th.value.value : []).map((h) => [h.targetGroupArn, h]));
  // The background sync has time to wait for what CloudWatch counted; a page takes it with its next poll instead.
  const [sparkR, trafficR] = await Promise.all([within(DECORATION_MS, sparkP), opts.light ? trafficP : within(DECORATION_MS, trafficP)]);
  const spark = sparkR?.ok ? sparkR.value : {};
  // Not answered (in time): the last answer stands, and when that is older than one a page may be given anyway, or
  // CloudWatch refused, nobody can say that no requests fail.
  const measured = trafficR?.ok ? trafficR.value : trafficRead.get(env.id);
  const measuredAge = measured ? now - measured.at : Infinity;
  if (trafficR && !trafficR.ok) notes.push(`failing requests: ${trafficR.error}`);
  else if (!trafficR && measuredAge > TRAFFIC_MS + CHART_STALE_MS) notes.push("failing requests: CloudWatch hasn't answered yet");

  // The cached list can be older than the health checks and still show the task a deployment has stopped since. A failure is
  // judged by the tasks there are now, or every restart that stops the old task first would raise an alert.
  const probed = await Promise.all(probes);
  const failsNow = (s: RawService, p: (typeof probed)[number]) =>
    (p.ok && probeFailing({ probe: p.value })) || s.targetGroupArns.some((a) => healthByTg.get(a)?.healthy === 0);
  const overtaken = svcList.some((s, i) => s.deployments.some((d) => d.rolloutState === "IN_PROGRESS") && failsNow(s, probed[i]));
  const reread = overtaken ? await settle(servicesNow(env)) : undefined;
  const newer = new Map(reread?.ok ? reread.value.value.map((s) => [s.name, s]) : []);

  const idle = new Set<string>(); // keys of services a deployment leaves without anything running
  const deploying = new Set<string>(); // names of services that are starting or being replaced
  const services: View[] = await Promise.all(
    svcList.map(async (listed, idx) => {
      const raw = newer.get(listed.name) ?? listed;
      const readAt = reread?.ok && raw !== listed ? reread.value.at : svcAt;
      const m = metas.get(raw.name)!;
      const runtime: Fetched<RawService> = { ok: true, value: raw };
      const probeR = probed[idx];
      const targets = raw.targetGroupArns.length ? raw.targetGroupArns.map((a) => healthByTg.get(a)).filter((x): x is TargetHealthDetail => !!x) : undefined;
      const signals: Signals = {
        runtime,
        probe: !m.healthcheck ? undefined : probeR.ok ? probeR.value : { url: m.healthcheck, pass: false, consecutiveFailures: 1, error: probeR.error },
        targets: th?.ok ? targets : undefined,
        box: raw.launchType === "EC2" ? box : undefined,
        fetchedAt: readAt,
      };
      const since = shortfallSince(env, raw, readAt);
      let d = deriveState(signals, now, { shortfallSince: since, startedAt: startedAt(env, raw, readAt) });
      if (d.state === "UP") starts.delete(`${env.id}/service:${raw.name}`);
      if (d.state === "DEPLOYING") deploying.add(raw.name);
      if (d.serving === false) idle.add(`service:${raw.name}`);
      if (raw.targetGroupArns.length && th && !th.ok) d = { ...d, state: d.state === "UP" ? "UNKNOWN" : d.state, reasons: [...d.reasons, `load balancer: ${th.error}`] };
      const sha = raw.taskDef ? parseImage(raw.taskDef.image).sha : undefined;
      const [commit, behind] = opts.light ? [undefined, undefined] : await Promise.all([within(COMMIT_MS, commitFor(m.repo, sha)), within(COMMIT_MS, behindBy(env, m.repo, sha))]);
      const mib = raw.launchType === "FARGATE" ? Number(raw.taskDef?.memory) : 0; // on EC2 the percentage is of what the task reserves
      return serviceView(env, runtime, m, d, cat?.routes ?? [], names, {
        checkedAt: readAt, probe: signals.probe, targets: signals.targets, commit, behind, locked: held(ecsKey(env, raw.name)),
        trends: [...trend("CPU", spark[`s${idx}`], percent), ...trend("Memory", spark[`m${idx}`], (v) => `${percent(v)}${mib ? ` of ${memory(mib)}` : ""}`)],
        autoscaling: raw.scalable ?? (scalR?.ok ? scalR.value.get(raw.name) : undefined), shortfallSince: since, operations: opsR?.ok ? opsR.value.get(raw.name) : undefined,
      });
    }),
  );
  if (compose) {
    const workloads = Object.entries(workloadsOf(consoleConfig().config, env.id));
    const hostsAt = hostsR?.ok ? hostsR.value.at : now;
    const views = await Promise.all(
      workloads.map(async ([id, w]) => {
        const p = w.healthcheck ? await settle(probe(w.healthcheck, askTwice(env, id, !!opts.light))) : undefined;
        const result = !p || !w.healthcheck ? undefined : p.ok ? p.value : { url: w.healthcheck, pass: false, consecutiveFailures: 1, error: p.error };
        const d = deriveWorkloadState(box ?? { ok: true, value: null }, result, now);
        if (d.serving === false) idle.add(`service:${id}`);
        return workloadView(env, id, w, d, result, hostsAt);
      }),
    );
    services.push(...views);
  }
  if (!svcsR.ok) services.push(unreadView(env, "service", "Services", env.cluster, svcsR.error, now));
  services.sort((a, b) => Number(!!(metas.get(a.id)?.infra ?? a.infra)) - Number(!!(metas.get(b.id)?.infra ?? b.infra)) || a.name.localeCompare(b.name));

  const infra: View[] = [];
  const hostsAt = hostsR?.ok ? hostsR.value.at : now;
  // ECS placement (task → container instance → EC2 instance); hidden services' tasks count, their tiles aren't listed.
  const where = svcAll.map((s) => ({ s, p: placement(s), tile: svcList.includes(s) ? `service:${s.name}` : undefined }));
  const unread = where.filter((x) => x.s.launchType === "EC2" && x.p.unplaced);
  const tiles = (l: typeof where) => l.flatMap((x) => (x.tile ? [x.tile] : []));
  const onHost = (id: string): OnHost => {
    const here = where.filter((x) => x.p.on.has(id));
    const sum = (k: "running" | "starting") => here.reduce((a, x) => a + x.p.on.get(id)![k], 0);
    return {
      services: tiles(here), maybe: tiles(unread.filter((x) => !x.p.on.has(id))), running: sum("running"), starting: sum("starting"),
      unknown: unread.reduce((a, x) => a + x.p.unplaced, 0),
    };
  };
  const composeOn: OnHost = { services: services.map((s) => s.key), maybe: [], running: 0, starting: 0, unknown: 0 };
  hosts.forEach((h, i) => infra.push(hostView(env, h, hostsAt, compose ? composeOn : onHost(h.id), trend("CPU", spark[`h${i}`], percent))));
  if (hostsR && !hostsR.ok) infra.push(unreadView(env, "box", "EC2 hosts", env.cluster || env.host || "", hostsR.error, now));
  // A list that couldn't be read now keeps its tiles from the last discovery, as unknown and with that time; one that
  // couldn't be read then either is one tile saying so (none may be shown although there are some).
  const kept = (v: View, r: Fetched<unknown> | undefined): View => (r && !r.ok ? { ...v, state: "UNKNOWN", reasons: [`couldn't be read: ${r.error}`], checkedAt: cat!.at, fetchedAt: cat!.at } : v);
  const readAt = (r: Fetched<{ at: number }> | undefined) => (r?.ok ? r.value.at : now);
  dbs.forEach((d, i) => infra.push(kept(dbView(env, d, readAt(dbsR), [...trend("CPU", spark[`d${i}`], percent), ...trend("Connections", spark[`c${i}`], (v) => String(Math.round(v)))]), dbsR)));
  for (const c of caches) infra.push(kept(cacheView(env, c, readAt(cachesR)), cachesR));
  for (const [kind, name, why] of [["database", "Databases", cat?.unread.databases], ["cache", "Caches", cat?.unread.caches]] as const) {
    if (!why) continue;
    infra.push(unreadView(env, kind, name, env.region, why, cat!.at));
    notes.push(`${name.toLowerCase()}: ${why}`);
  }

  // Load balancer: target groups rolled up with the desired counts of their services (F01: a parked service's empty
  // group is idle, not down), its listeners from lbConfig per ARN, traffic per own ALB (R22).
  let lb: LbState | null = null;
  let lbArn: string | undefined;
  if (tgs.length) {
    const tglbR = (await tglbP)!;
    const tglb = tglbR.ok ? tglbR.value : {};
    if (!tglbR.ok) notes.push(`load balancer lookup: ${tglbR.error}`);
    if (!th!.ok) {
      lb = { state: "UNKNOWN", reasons: [th!.error], internet: true };
      notes.push(`target health: ${th!.error}`);
    } else {
      const roll = lbRollup(svcList.map((s) => ({ ...s, deploying: deploying.has(s.name) })), th!.value.value);
      lb = { state: roll.state, reasons: [roll.reason], internet: true };
    }
    const primary = await lbP;
    lbArn = primary?.arn;
    if (primary && !primary.cfg.ok) notes.push(`load balancer: ${primary.cfg.error}`);
    if (primary?.cfg.ok) {
      const { value: cfg, at: cfgAt } = primary.cfg.value;
      const health = new Map<string, TargetHealthDetail>(healthByTg);
      // Every group on this load balancer is listed: the services' groups are read already, the others once (cached).
      const extra = cfg.targetGroups.map((g) => g.arn).filter((a) => !healthByTg.has(a));
      const more = extra.length ? await settle(targetHealthOf(env, extra)) : undefined;
      for (const h of more?.ok ? more.value.value : []) health.set(h.targetGroupArn, h);
      const full: RawLb = { ...cfg, targetGroups: cfg.targetGroups.map((g) => ({ ...g, targets: health.get(g.arn)?.targets ?? [] })) };
      lb.internet = full.scheme === "internet-facing";
      const svcByTg = new Map(svcList.flatMap((s) => s.targetGroupArns.map((a) => [a, s.name] as [string, string])));
      const desiredByTg = new Map<string, number>();
      for (const s of svcList) for (const a of new Set(s.targetGroupArns)) desiredByTg.set(a, (desiredByTg.get(a) ?? 0) + s.desired);
      const others = new Set(Object.values(tglb).filter((a) => a && a !== primary.arn)).size;
      infra.unshift(lbView(env, full, lb, svcByTg, names, health, desiredByTg, measured?.value?.rates.total, Math.min(cfgAt, th?.ok ? th.value.at : now), others));
    }
  }

  // What else says something is wrong: alarms on what they watch, and requests that fail.
  const home = homeRegion();
  const account = env.clusterArn?.split(":")[4] ?? "";
  const refs = new Map<string, string[]>([
    ...svcList.map((s) => [`service:${s.name}`, [keys.ecsService(env.cluster, s.name, env.region, home)]] as [string, string[]]),
    ...hosts.map((h) => [`box:${h.id}`, [arnOf.ec2Instance(env.region, account, h.id)]] as [string, string[]]),
    ...dbs.map((d) => [`database:${d.id}`, [arnOf.rdsDb(env.region, account, d.id), ...(d.aurora ? [arnOf.rdsCluster(env.region, account, d.aurora)] : [])]] as [string, string[]]),
    ...caches.map((c) => [`cache:${c.id}`, [arnOf.elasticacheRg(env.region, account, c.id), ...[c.id, ...(c.memberClusters ?? [])].map((id) => arnOf.elasticacheCluster(env.region, account, id))]] as [string, string[]]),
    ...(lbArn ? [["loadbalancer:alb", [lbArn]] as [string, string[]]] : []),
  ]);
  const scope: AlarmScope = { accountId: account || undefined, refs, targetGroups: Object.fromEntries(svcAll.flatMap((s) => s.targetGroupArns.map((a) => [a, keys.ecsService(env.cluster, s.name, env.region, home)]))) };
  const alarms = alarmsR.ok ? firingIn(env, scope, alarmsR.value.value) : [];
  const faults = measured?.value?.faults;
  const asOf = measuredAge > TRAFFIC_MS + CHART_STALE_MS ? `, read ${ageText(measuredAge)}` : "";
  for (const r of [...services, ...infra]) {
    const fault = r.kind === "service" ? faults?.services[r.id] : r.kind === "loadbalancer" && lbArn ? faults?.lbs[lbArn] : undefined;
    const signals = [...alarmsOn(scope, r.key, alarms).map(alarmSignal), ...(fault ? [{ source: "requests" as const, text: `${fault.text}${asOf}` }] : []), ...(r.signals ?? [])];
    if (signals.length) r.signals = signals;
  }

  const summary = emptySummary();
  for (const r of [...services, ...infra]) summary[r.state]++;
  const oneHost = hosts.length === 1 ? hosts[0] : undefined;
  const freshness: Freshness = {
    observedAt: svcsR.ok ? svcAt : undefined,
    // Two sampler intervals: the services read can be up to ~30 s old when served (cache plus delivery); each tile
    // still turns UNKNOWN on its own fetchedAt after LIMITS.staleMs.
    staleAfterMs: 2 * SAMPLER_INTERVAL_MS,
    source: compose ? (cloud.kind === "mock" ? "simulated EC2 + health checks" : "EC2 + health checks") : cloud.kind === "mock" ? "simulated ECS" : "ECS",
    completeness: !svcsR.ok ? "unknown" : notes.length ? "partial" : "complete",
    ...(svcsR.ok ? {} : { error: svcsR.error, refreshFailedAt: now }),
    ...(notes.length ? { notes } : {}),
  };
  const out: EnvOverview = {
    env: env.id,
    region: env.region,
    checkedAt: Math.min(svcAt, now),
    frame: compose
      ? { kind: "box", title: oneHost ? (oneHost.tags.Name ?? oneHost.id) : env.host ?? "EC2 box", subtitle: "docker compose on EC2", boxKey: oneHost ? `box:${oneHost.id}` : undefined }
      : ec2 && hosts.length
      ? { kind: "box", title: oneHost ? (oneHost.tags.Name ?? oneHost.id) : `${hosts.length} EC2 hosts`, subtitle: `ECS on EC2 · cluster ${env.cluster}`, boxKey: oneHost ? `box:${oneHost.id}` : undefined }
      : { kind: "fargate", title: "Fargate", subtitle: `ECS Fargate · cluster ${env.cluster}` },
    services,
    infra,
    summary,
    source: cloud.kind,
    topology: topology(cat, services, infra, lb, measured?.value?.rates),
    freshness,
  };
  // Read for an AWS connection that has since been switched away from: answered, never published.
  if (generation() === born) publish(env, out, now, { idle, alarms: alarmsR.ok ? alarmsR.value : undefined, scope, traffic: trafficR?.ok ? trafficR.value : undefined });
  if (!opts.light) for (const r of [...services, ...infra]) r.uptime = uptime(`${env.id}/${r.key}`, now);
  return out;
}

const DECORATION_MS = 1_500; // charts and request rates
const COMMIT_MS = 300; // commit titles and how far a branch is ahead

// A list that couldn't be read, as one tile: nobody should take its absence for "there are none".
const unreadView = (env: EnvInfo, kind: View["kind"], name: string, subtitle: string, error: string, at: number): View => ({
  key: `${kind}:?`, kind, env: env.id, id: "?", name, subtitle, state: "UNKNOWN", reasons: [`couldn't be read: ${error}`], checkedAt: at, stats: [], properties: [], actions: [], tabs: ["overview"], readOnly: true,
});

// ALB requests per minute per service and for the env's load balancers, each target group on its own ALB, and
// which of them fail. A page may get numbers some minutes old while newer ones are fetched; the background sync asks.
type Rates = ReturnType<typeof trafficRates>;
interface TrafficRead { value?: { rates: Rates; faults: RequestFaults }; at: number } // no value: nothing to measure
const TRAFFIC_MS = 60_000;
async function traffic(env: EnvInfo, cloud: Cloud, raw: RawService[], tglb: Record<string, string>, wait: boolean): Promise<TrafficRead> {
  const plan = trafficPlan(raw, tglb);
  if (!plan.specs.length) return { at: Date.now() };
  const key = plan.specs.map((s) => s.dims.TargetGroup ?? s.dims.LoadBalancer).join(",");
  const r = await cached(`rates:${at(env)}:${key}`, TRAFFIC_MS, () => cloud.metrics([...plan.specs, ...errorSpecs(plan)], lastMinutes(15)), wait ? {} : { staleMs: CHART_STALE_MS });
  return { value: { rates: trafficRates(plan, r.value, r.at), faults: requestFaults(plan, r.value, r.at) }, at: r.at };
}

export const worstState = (o: EnvOverview): State =>
  [...o.services, ...o.infra].reduce<State>((w, r) => (STATE_RANK[r.state] < STATE_RANK[w] ? r.state : w), "UP");

// ---------- the background sampler ----------

// The live views' own freshness yardstick (an overview read can be up to ~30 s old when served). The background pace is
// set by src/lib/sync-rules.ts instead: every CONSOLE_SYNC_MINUTES while someone uses the console, paused otherwise.
export const SAMPLER_INTERVAL_MS = 30_000;
const syncMs = () => syncIntervalMs(process.env);
const SAMPLER_CONCURRENCY = 4;

const paused = (st: SamplerState | undefined) => !!st && !st.running && st.nextAt === undefined && st.lastTickAt !== undefined;

// How old the last look at an env is, whoever made it: /api/envs and /api/issues mark it stale (worst UNKNOWN)
// after samplerStaleIntervals sync intervals without one — including while monitoring is paused because nobody uses the
// console: that view is honestly "last checked …" until the next request wakes it.
export function samplerStatus(envId: string, now = Date.now()): { sampledAt?: number; stale: boolean; reason?: string } {
  const sampledAt = sampled.get(envId);
  const s = samplerStaleness({ sampledAt, startedAt: shared.sampler?.startedAt, now, intervalMs: syncMs(), intervals: LIMITS.samplerStaleIntervals, paused: paused(shared.sampler) });
  return { ...(sampledAt !== undefined ? { sampledAt } : {}), ...s };
}

// When the background sync last ran and runs next, and the last time nothing was watched. Not how old an environment's
// state is: an open page reads it in between (samplerStatus).
export function samplerHealth(): {
  startedAt?: number; lastTickAt?: number; lastTickMs?: number; running: boolean; nextAt?: number; intervalMs: number; pending: number;
  paused: boolean; pausedAt?: number; lastPause?: { from: number; to: number };
} {
  const s = shared.sampler;
  const base = { intervalMs: syncMs(), pending: s?.pending ?? 0, paused: paused(s) };
  return s ? { ...base, startedAt: s.startedAt, lastTickAt: s.lastTickAt, lastTickMs: s.lastTickMs, running: s.running, nextAt: s.nextAt, pausedAt: s.pausedAt, lastPause: s.lastPause } : { ...base, running: false };
}

// Everything that needs attention right now (GET /api/issues, issues.list). readStale: look at an environment nobody has
// looked at lately instead of only saying so.
export async function currentIssues(o: { readStale?: boolean } = {}): Promise<Issue[]> {
  const envs = await listEnvs();
  if (o.readStale) await Promise.allSettled(envs.filter((e) => samplerStatus(e.id).stale || !latest.has(e.id)).map((e) => overview(e.id, { light: true })));
  const now = Date.now();
  // The alarms are read per region, by whichever environment is looked at: they are matched with every one's resources here.
  const shown = new Set<string>();
  const all = new Map<string, FiringAlarm>();
  const looks = envs.map((env) => {
    const [o, scope, raw] = [latest.get(env.id), alarmScopes.get(env.id), alarmsRead.get(env.region)?.value];
    const alarms = scope && raw ? firingIn(env, scope, raw) : [];
    for (const a of alarms) all.set(a.arn, a);
    const lit = (r: ResourceView): ResourceView => {
      const mine = scope ? alarmsOn(scope, r.key, alarms) : [];
      for (const a of mine) shown.add(a.arn);
      return { ...r, signals: [...mine.map(alarmSignal), ...(r.signals ?? []).filter((s) => s.source !== "alarm")] };
    };
    return { env, status: samplerStatus(env.id, now), overview: o && { services: o.services.map(lit), infra: o.infra.map(lit) } };
  });
  // On nothing any environment shows: known once every environment of the region was looked at.
  const loose = [...all.values()].filter((a) => !shown.has(a.arn) && envs.every((e) => e.region !== a.region || alarmScopes.has(e.id)));
  const issues = buildIssues(looks, await hostIssues().catch(() => []), loose, (env, key) => {
    const { since, seenSince } = uptime(`${env}/${key}`, now);
    return { ...(since !== undefined ? { since } : {}), ...(seenSince !== undefined ? { seenSince } : {}) };
  });
  // Regions that have not named their clusters since the console started: nobody knows what is wrong there. One entry.
  const lost = unreadRegions().filter((x) => !envs.some((e) => e.region === x.region));
  if (lost.length) {
    const reasons = lost.map((x) => `the environments in ${x.region} couldn't be listed: ${x.error}`);
    issues.push({ env: "", envLabel: lost.length === 1 ? "Region" : "Regions", protected: false, key: "regions", kind: "region", name: lost.map((x) => x.region).join(", "), state: "UNKNOWN", source: "state", reasons, href: "/settings/environments" });
  }
  return issues;
}

// Background sampler: reads every environment so uptime, alerts and "AWS accepted → verified" don't depend on who has a
// page open. Its pace follows src/lib/sync-rules.ts: every CONSOLE_SYNC_MINUTES while someone uses the console, every 30 s
// while a change waits to be verified, paused otherwise (the proxy's markActive() wakes it). Light mode keeps it to
// describes, probes and the request counts that tell failing requests (no charts, no GitHub). One tick at a time, four environments at a time; failures
// are logged, never swallowed. Paused time is "not observed" in uptime, never counted as down.
export function startSampler() {
  const g = globalThis as { __consoleSampler?: unknown };
  if (shared.sampler || g.__consoleSampler) return; // one per process (an older copy of this module used __consoleSampler)
  const st: SamplerState = { startedAt: Date.now(), running: false };
  shared.sampler = st;
  g.__consoleSampler = st;
  const arm = (delay: number | null) => {
    if (st.timer) clearTimeout(st.timer);
    st.timer = undefined;
    st.nextAt = delay === null ? undefined : Date.now() + delay;
    if (delay === null) return void (st.pausedAt ??= Date.now());
    st.timer = setTimeout(() => void tick(), delay);
    st.timer.unref?.();
  };
  const tick = (): Promise<void> => {
    if (st.current) return st.current; // one at a time: a wake or "Refresh now" joins the sync in progress
    st.running = true;
    const t0 = Date.now();
    st.lastPause = pauseWorthTelling(st.pausedAt, t0, syncMs()) ?? st.lastPause;
    st.pausedAt = undefined;
    st.current = (async () => {
      try {
        await sampleOnce(st);
      } catch (e) {
        log(50, "sampler: tick failed", { err: errText(e) });
      } finally {
        st.running = false;
        st.current = undefined;
        st.lastTickAt = Date.now();
        st.lastTickMs = st.lastTickAt - t0;
        arm(nextSyncDelay({ lastActiveAt: lastActiveAt(), pending: st.pending ?? 0, failed: st.failed ?? 0, intervalMs: syncMs(), now: Date.now() }));
      }
    })();
    return st.current;
  };
  // Someone came back, or made a change: sync now (or shortly), unless one is running or due sooner anyway.
  onWake((delay) => {
    if (st.current) return;
    if (st.nextAt !== undefined && st.nextAt <= Date.now() + delay) return;
    arm(delay);
  });
  st.tickNow = tick;
  // Following another console's switch of the AWS connection is a database read, not AWS: it keeps its 30-second pace
  // even while the sync is paused (docs/configuration.md), so a change planned against the old account is still refused.
  setInterval(() => void import("./connection.ts").then((c) => c.syncConnection()).catch(() => {}), SAMPLER_INTERVAL_MS).unref?.();
  void tick();
}

// "Refresh now": drop the cached AWS reads and run a full background sync, waiting for it (a sync already running is
// joined, not repeated). The route rate-limits it.
export async function syncNow(): Promise<{ syncedAt: number }> {
  for (const prefix of ["svc:", "hosts:", "dbs:", "caches:", "alarms:", "rates:", "tgh:", "lb:", "revs:", "events:", "discovery:", "runs:"]) invalidate(prefix);
  const st = shared.sampler;
  if (st?.tickNow) await st.tickNow();
  return { syncedAt: st?.lastTickAt ?? Date.now() };
}

async function sampleOnce(st: SamplerState) {
  // Another console sharing the database may have switched the AWS connection, the database may only now be up, and AWS
  // may still owe this connection's scope check. An identity AWS won't confirm shows on Settings → AWS connection and in
  // every call: no need to log it each tick.
  await import("./connection.ts").then((c) => c.syncConnection()).catch(() => {});
  if (connectionState().unloaded) return; // the database is still down: the connection is unknown, nothing is sampled
  const born = generation();
  let envs: EnvInfo[];
  try {
    envs = await listEnvs();
  } catch (e) {
    log(40, "sampler: listing environments failed", { err: errText(e) });
    return;
  }
  const queue = [...envs];
  let whole = true;
  await Promise.allSettled(
    Array.from({ length: Math.min(SAMPLER_CONCURRENCY, queue.length) }, async () => {
      for (let env = queue.shift(); env; env = queue.shift()) if (!(await sampleEnv(env))) whole = false;
    }),
  );
  if (generation() !== born) return; // switched mid-tick: the next tick starts on the new connection
  st.failed = whole ? 0 : (st.failed ?? 0) + 1;
  // R23: hosts launched for a cluster that never joined it (provision.ts); never allowed to stop the sampler. Imported
  // when needed: provision.ts imports this module.
  try {
    await (await import("./provision.ts")).reconcileHostReservations(envs);
  } catch (e) {
    log(40, "sampler: host reservations not reconciled", { err: errText(e) });
  }
  st.pending = await verifyOperations(envs).catch((e) => {
    log(40, "sampler: operation verification failed", { err: errText(e) });
    return st.pending ?? 0;
  });
  if (!st.prunedAt || Date.now() - st.prunedAt > 3600_000) {
    st.prunedAt = Date.now();
    await getDb()
      // The newest row of a resource stays however old it is: it says what state it was last known in, and since when.
      .then((db) => db.run("DELETE FROM state_changes WHERE at < ? AND at < (SELECT MAX(t.at) FROM state_changes t WHERE t.env = state_changes.env AND t.rkey = state_changes.rkey)", [Date.now() - HISTORY_DAYS * 86_400_000]))
      .catch((e) => log(40, "sampler: could not prune state history", { err: errText(e) }));
  }
}

// Reads one environment (overview() publishes what it finds); false when a part of it couldn't be read.
async function sampleEnv(env: EnvInfo): Promise<boolean> {
  try {
    const o = await overview(env.id, { light: true });
    // What ECS forgets (events, finished deployments) is kept from here. Imported when needed: changes.ts imports this module.
    await import("./changes.ts").then((c) => c.recordEnv(env)).catch((e) => log(40, "sampler: ECS events not kept", { env: env.id, err: errText(e) }));
    return o.freshness?.completeness === "complete";
  } catch (e) {
    log(40, "sampler: env overview failed", { env: env.id, err: errText(e) });
    return false;
  }
}

// The spans during which an env was watched, persisted so a restart can tell watched time from downtime: at most once a
// minute, because an open page reads every 10 seconds.
function watched(envId: string, t: number) {
  const next = extendSpans(spans.get(envId) ?? [], t, sampleCapMs());
  spans.set(envId, next);
  if (t - (spansSaved.get(envId) ?? 0) < 60_000) return;
  spansSaved.set(envId, t);
  void getDb()
    .then((db) => db.run("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", [`observed:${envId}`, JSON.stringify(next)]))
    .catch((e) => log(40, "state history: could not persist observed spans", { env: envId, err: errText(e) }));
}

// After a restart: rebuild an env's resource histories, last known states and open incidents from state_changes and the
// spans it was watched, once per process and before this process publishes anything for it (so its first look isn't
// mistaken for a change, and one that is a change is reported).
function restoreEnv(env: EnvInfo): Promise<void> {
  let p = restoring.get(env.id);
  if (!p) {
    p = restoreHistory(env).catch((e) => log(40, "state history: could not restore", { env: env.id, err: errText(e) }));
    restoring.set(env.id, p);
  }
  return p;
}

interface StateRow { rkey: string; state: State; at: number; exact: number | null; serving: number | null }
const transitionOf = (r: StateRow): Transition => ({ at: Number(r.at), state: r.state, exact: Number(r.exact) === 1, ...(r.serving !== null && Number(r.serving) === 0 ? { serving: false } : {}) });

async function restoreHistory(env: EnvInfo) {
  const born = generation();
  const db = await getDb();
  const now = Date.now();
  const saved = parseJson<Span[]>((await db.get<{ value: string }>("SELECT value FROM settings WHERE key = ?", [`observed:${env.id}`]))?.value);
  const envSpans = Array.isArray(saved) ? saved.filter((s) => Array.isArray(s) && s.length === 2 && s.every((n) => typeof n === "number")) : [];
  const rows = await db.all<StateRow>("SELECT rkey, state, at, exact, serving FROM state_changes WHERE env = ? ORDER BY at", [env.id]);
  if (generation() !== born) return; // the AWS connection changed meanwhile: these rows may be the previous account's
  if (envSpans.length && !spans.has(env.id)) spans.set(env.id, envSpans);
  for (const [rkey, list] of groupBy(rows, (r) => r.rkey)) {
    const k = `${env.id}/${rkey}`;
    const changes = list.map(transitionOf);
    restore(k, rebuild(changes, envSpans, now), sinceIn(changes), changes.at(-1));
    const last = seenIn(changes);
    if (last && !seen.has(k)) seen.set(k, last);
  }
}

// One resource's state over the last hours (GET /api/overview/history): the share of the watched time it was good, and
// every change with whether the console saw it happen.
export async function stateHistory(envId: string, key: string, hours: number) {
  const env = await envInfo(envId);
  await restoreEnv(env); // the watched spans
  const rows = await (await getDb()).all<StateRow>("SELECT rkey, state, at, exact, serving FROM state_changes WHERE env = ? AND rkey = ? ORDER BY at", [env.id, key]);
  if (!rows.length) throw new HttpError(404, `nothing is known about "${key}" in ${env.id}`);
  return historyOf(rows.map(transitionOf), spans.get(env.id) ?? [], Date.now(), hours * 3600_000);
}

// "AWS accepted" → verified (REVIEW): ECS operations of the last hour whose service is steady on the new state are
// marked verified; ones that failed a rollout or didn't settle within 15 minutes, failed.
// Answers how many are still waiting, so the sampler keeps its 30-second pace until they settle.
async function verifyOperations(envs: EnvInfo[]): Promise<number> {
  const now = Date.now();
  const rows = await (await getDb()).all<OpRow>(
    `SELECT id, action, actor, env, region, targets, params, result, state, verify, error, created_at FROM operations WHERE state = 'succeeded' AND verify IS NULL AND created_at > ? AND ${VERIFIED_ACTION_SQL} ORDER BY created_at LIMIT 100`,
    // Not before the current AWS account (or home region) took over: an earlier one's same-named services aren't these.
    [Math.max(now - 3600_000, connectionState().scope?.since ?? 0)],
  );
  let waiting = 0;
  for (const r of rows) {
    if (!VERIFIED_ACTION.test(r.action)) continue;
    const target = serviceOfOp(r.action, parseJson(r.targets), envs.find((e) => e.id === r.env)?.cluster);
    const env = target && envs.find((e) => e.region === target.region && e.cluster === target.cluster);
    if (!target || !env) continue; // nothing this console can check: never holds the 30-second pace
    waiting++;
    const list = await settle(servicesRaw(env));
    const svc = list.ok ? list.value.value.find((s) => s.name === target.service) : null;
    const v = verifyOutcome({ action: r.action, createdAt: Number(r.created_at), params: parseJson<Record<string, unknown>>(r.params), result: parseJson<Record<string, unknown>>(r.result) }, svc, now);
    if (v.result === "verified") await markVerified(r.id, true);
    else if (v.result === "failed") await markVerified(r.id, false, v.detail);
    if (v.result === "verified" || v.result === "failed") waiting--;
  }
  return waiting;
}

// Hosts launched for a cluster that never joined it (R23; b-provisioning marks the reservation failed): issues for
// /api/issues for a day.
export async function hostIssues(): Promise<{ env: string; cluster: string; id: string; reason: string; at: number }[]> {
  const rows = await (await getDb()).all<{ env: string; cluster: string; instance_ids: string; detail: string | null; created_at: number }>(
    "SELECT env, cluster, instance_ids, detail, created_at FROM host_reservations WHERE state = 'failed' AND created_at > ? ORDER BY created_at DESC LIMIT 50",
    [Math.max(Date.now() - 86_400_000, connectionState().scope?.since ?? 0)], // never another account's same-named env
  );
  return rows.flatMap((r) => {
    const ids = parseJson<unknown>(r.instance_ids);
    const list = Array.isArray(ids) ? ids.filter((x): x is string => typeof x === "string") : [];
    return (list.length ? list : ["?"]).map((id) => ({ env: r.env, cluster: r.cluster, id, reason: r.detail || `host ${id} launched but never joined ${r.cluster}`, at: Number(r.created_at) }));
  });
}

// ---------- revisions / events / metrics ----------

export async function liveService(env: EnvInfo, service: string) {
  const live = (await servicesRaw(env)).value.find((s) => s.name === service);
  if (!live) throw new HttpError(404, `service "${service}" not found in ${env.cluster}`);
  return live;
}

// The containers whose images a revision needs: the essential ones (all, when ECS didn't say), else its main image.
const essentials = (r: RawRevision, main?: string) => {
  const list = r.containers?.length ? r.containers.filter((c) => c.essential !== false) : [];
  return list.length ? list : [{ name: main ?? "main", image: r.image }];
};

// Do these revisions' images still exist? One question to ECR per repository for all of them, kept 5 min; a switch
// asks again. Only ECR can be asked, and an image in another account's registry isn't checked.
async function imageChecks(cloud: Cloud, revs: { arn: string; containers: { name: string; image: string }[] }[]): Promise<ContainerCheck[][]> {
  const refs = revs.map((r) =>
    r.containers.map((c) => {
      const p = parseImageRef(c.image);
      return { p, own: parseArn(r.arn)?.account, ref: { container: c.name, image: c.image, ecr: p.ecr, repository: p.repository, tag: p.tag, digest: p.digest } };
    }),
  );
  const foreign = (x: (typeof refs)[number][number]) => !!x.own && x.p.registry.split(".")[0] !== x.own;
  const what = (x: (typeof refs)[number][number]) => x.p.digest ?? x.p.tag ?? "latest";
  // Registry-qualified, so a repository is read in its own registry's region.
  const byRepo = groupBy(refs.flat().filter((x) => x.p.ecr && !foreign(x)), (x) => `${x.p.registry}/${x.p.repository}`);
  const found = new Map(
    await Promise.all(
      [...byRepo].map(async ([repo, list]) => {
        const wanted = [...new Map(list.map((x) => [what(x), x.p.digest ? { digest: x.p.digest } : { tag: x.p.tag ?? "latest" }])).entries()];
        const r = await settle(cached(`img:${repo}:${wanted.map(([k]) => k).join(",")}`, 5 * 60_000, () => cloud.imagesExist(repo, wanted.map(([, ref]) => ref))));
        return [repo, r.ok ? { ok: true as const, value: new Map(wanted.map(([k], i) => [k, r.value.value[i]])) } : r] as const;
      }),
    ),
  );
  return refs.map((list) =>
    list.map((x): ContainerCheck => {
      if (!x.p.ecr) return { ref: x.ref, found: null };
      if (foreign(x)) return { ref: x.ref, error: `registry of account ${x.p.registry.split(".")[0]}, not checked` };
      const r = found.get(`${x.p.registry}/${x.p.repository}`)!;
      return r.ok ? { ref: x.ref, found: r.value.get(what(x)) ?? null } : { ref: x.ref, error: r.error };
    }),
  );
}

// The digest each container of the live revision actually runs (most running tasks agree), from DescribeTasks (F68).
function liveDigests(live: RawService): Map<string, string> {
  const votes = new Map<string, Map<string, number>>();
  for (const t of live.tasks) {
    if (t.lastStatus !== "RUNNING" || t.taskDefinition !== live.taskDef?.arn || !t.imageDigests) continue;
    for (const [c, d] of Object.entries(t.imageDigests)) {
      const m = votes.get(c) ?? new Map<string, number>();
      m.set(d, (m.get(d) ?? 0) + 1);
      votes.set(c, m);
    }
  }
  return new Map([...votes].map(([c, m]) => [c, [...m].sort((a, b) => b[1] - a[1])[0][0]]));
}

// Did database migrations change between two commits (F07, R25)? true/false only from a complete comparison (ci.ts
// migrationsChanged, b-observability); anything else is "unknown" with the reason, and still needs the acknowledgement.
async function migrationsFor(repo: string, older: string, newer: string, paths: string[]): Promise<{ migrations: boolean | "unknown"; why?: string }> {
  try {
    const r = await migrationsChanged(repo, older, newer, paths);
    return r.changed === "unknown" ? { migrations: "unknown", why: r.why || "comparison incomplete" } : { migrations: r.changed };
  } catch (e) {
    return { migrations: "unknown", why: migrationsWhy(e) };
  }
}

async function revisionFacts(env: EnvInfo, live: RawService): Promise<RevisionView[]> {
  const cloud = await cloudFor(env);
  const m = await metaOf(env, live);
  const family = m.family ?? live.taskDef?.family;
  if (!family) return [];
  // A revision's image is its main container's: the one this service runs as (it may name its own — mainHint).
  const main = live.taskDef?.main;
  const revs = (await cached(`revs:${inRegion(family, env.region)}`, 15_000, () => cloud.revisions(family))).value
    .map((r) => ({ ...r, image: r.containers?.find((c) => c.name === main)?.image ?? r.image }));
  const liveArn = live.taskDef?.arn;
  const liveRev = revs.find((r) => r.arn === liveArn);
  const liveSha = liveRev ? parseImage(liveRev.image).sha : undefined;
  const liveMain = liveRev ? (essentials(liveRev, main).find((c) => c.name === main) ?? essentials(liveRev, main)[0]) : undefined;
  const digests = liveDigests(live);
  const needs = revs.map((r) => essentials(r, main));
  const checked = await imageChecks(cloud, revs.map((r, i) => ({ arn: r.arn, containers: needs[i] })));
  // Values are compared here and stay here: only the names of what differs go out.
  const parts = await Promise.all(revs.map(async (r) => {
    const env = await settle(cloud.containerEnv(r.arn));
    return { ...r, env: env.ok ? env.value : undefined };
  }));
  const liveParts = parts.find((r) => r.arn === liveArn);
  return Promise.all(
    revs.map(async (r, i): Promise<RevisionView> => {
      const img = parseImage(r.image);
      const containers = needs[i];
      const checks = checked[i];
      const verdict = imageVerdict(checks);
      const mainC = containers.find((c) => c.name === main) ?? containers[0];
      const mainRef = parseImageRef(mainC.image);
      const mainCheck = checks.find((c) => c.ref.container === mainC.name);
      const mt = mutableTag({
        tag: mainRef.tag, digestPinned: !!mainRef.digest, current: mainCheck?.found?.digest, live: digests.get(mainC.name),
        isLive: r.arn === liveArn, sameRefAsLive: !!liveMain && liveMain.image === mainC.image,
        pushedAt: mainCheck?.found?.pushedAt, registeredAt: r.registeredAt,
      });
      // Only a service with a repository and migration paths can be checked; there, a revision whose commit can't be
      // told (a tag without a git sha, on either side) is "unknown" — never a silent "no migrations" (R25).
      let mig: { migrations?: boolean | "unknown"; why?: string } = {};
      if (m.repo && m.migrations.length && r.arn !== liveArn) {
        if (!img.sha || !liveSha) mig = { migrations: "unknown", why: `the ${img.sha ? "live revision's" : "revision's"} image tag carries no git sha` };
        else if (img.sha !== liveSha) {
          const [older, newer] = r.revision < (liveRev?.revision ?? 0) ? [img.sha, liveSha] : [liveSha, img.sha];
          mig = await migrationsFor(m.repo, older, newer, m.migrations);
        }
      }
      return {
        arn: r.arn, revision: r.revision, image: r.image, tag: img.tag, sha: img.sha, registeredAt: r.registeredAt, live: r.arn === liveArn,
        imagePresent: verdict.present, imageCheck: verdict.imageCheck, ...(verdict.why ? { imageCheckWhy: verdict.why } : {}),
        ...((mainCheck?.found?.digest ?? mainRef.digest) ? { digest: mainCheck?.found?.digest ?? mainRef.digest } : {}),
        ...(mt.mutable ? { mutableTag: true, mutableTagWhy: mt.why } : {}),
        commit: await commitFor(m.repo, img.sha),
        ...(mig.migrations !== undefined ? { migrations: mig.migrations } : {}),
        ...(mig.why ? { migrationsWhy: mig.why } : {}),
        ...(liveParts && r.arn !== liveArn ? { diff: revisionDiff(parts[i], liveParts, main) } : {}),
        ...(r.older ? { older: true } : {}),
      };
    }),
  );
}

export async function revisions(envId: string, service: string): Promise<RevisionView[]> {
  const env = await envInfo(envId);
  const live = await liveService(env, service);
  const out = await revisionFacts(env, live);
  // CI conclusion per sha, from the branch's recent runs (one call, ETag-cached).
  const repo = (await metaOf(env, live)).repo;
  if (repo && env.branch) {
    try {
      const runs = await recentRuns(repo, env.branch, BRANCH_RUNS);
      for (const r of out) {
        const mine = runs.filter((x) => x.sha === r.sha && !/deploy/i.test(x.workflow));
        if (!mine.length) continue;
        r.ci = mine.some((x) => x.status !== "completed") ? "in_progress" : mine.every((x) => x.conclusion === "success") ? "success" : mine.some((x) => x.conclusion === "failure") ? "failure" : "cancelled";
      }
    } catch {
      /* CI unknown is shown as unknown */
    }
  }
  return out;
}

// ECS service events, newest first: from the batched DescribeServices the overview already made (F11), else one call.
export async function events(envId: string, service: string) {
  const env = await envInfo(envId);
  const live = (await servicesRaw(env)).value.find((s) => s.name === service);
  if (live?.events) return live.events;
  const cloud = await cloudFor(env);
  return (await cached(`events:${at(env)}:${service}`, 5_000, () => cloud.events(env.cluster, service))).value;
}

// ---------- actions (every one through the mutation coordinator, R04) ----------

// Who a change runs as: an audit display string (routes, operations) or a full coordinator actor.
export type Who = string | MutationActor;
const actorOf = (who: Who, ip?: string): MutationActor => (typeof who === "string" ? { display: who, kind: "person", ...(ip ? { ip } : {}) } : { ...who, ...(ip && !who.ip ? { ip } : {}) });
const envRef = (env: EnvInfo) => ({ id: env.id, label: env.label, protected: env.protected, region: env.region });

// Restart / stop / start / switch. Under the service's canonical key: re-read the live service, run the guards on what
// AWS says now, record the intent, then call ECS. "AWS accepted" comes back with the operation id; the sampler marks it
// verified once the service is steady on the new state.
export async function act(envId: string, service: string, body: unknown, who: Who, ip?: string): Promise<ActionResult> {
  const parsed = parseActionBody(body);
  if (!parsed.ok) throw new HttpError(parsed.status, parsed.error);
  const req = parsed.req;
  const env = await envInfo(envId);
  const cloud = await cloudFor(env);
  try {
    const { operationId, result } = await mutate(
      { action: `services.${req.action}`, actor: actorOf(who, ip), env: envRef(env), target: service, keys: [ecsKey(env, service)], reason: req.reason, params: {} },
      async (h) => {
        invalidate(`svc:${at(env)}`);
        const live = await liveService(env, service);
        const m = await metaOf(env, live);
        let facts: RevisionFact[] | undefined;
        if (req.action === "switch") {
          if (m.family) invalidate(`revs:${inRegion(m.family, env.region)}`);
          invalidate("img:"); // whether the image is still there is asked now, not a minute ago
          facts = (await revisionFacts(env, live)).map((r) => ({ arn: r.arn, imagePresent: r.imagePresent, sha: r.sha, migrations: r.migrations, migrationsWhy: r.migrationsWhy }));
        }
        const ctx: ActionContext = {
          env: env.id, protected: env.protected, service, desired: live.desired, inProgress: live.deployments.some((d) => d.rolloutState === "IN_PROGRESS"),
          isSelf: m.self, locked: false, liveArn: live.taskDef?.arn, revisions: facts,
        };
        const check = checkAction(req, ctx);
        if (!check.ok) throw new HttpError(check.status, check.error);
        const startCount = req.action === "start" ? ((await recallDesired(env.id, service)) ?? 1) : undefined;
        const desiredAfter = req.action === "stop" ? 0 : startCount;
        await h.intent({ from: live.taskDef?.arn, to: req.revisionArn, desiredBefore: live.desired, desiredAfter });
        if (req.action === "stop") await rememberDesired(env.id, service, live.desired);
        const requestId = await cloud.updateService(env.cluster, service, {
          desired: desiredAfter,
          taskDefinition: req.action === "switch" ? req.revisionArn : undefined,
          force: req.action === "restart" ? true : undefined,
        });
        h.requestId(requestId);
        return requestId;
      },
    );
    return { ok: true, requestId: result, operationId, verification: "accepted" };
  } finally {
    invalidate(`svc:${at(env)}`);
    invalidate(`events:${at(env)}:${service}`);
  }
}

// Start/stop an EC2 container instance or an RDS instance that belongs to the env, under its canonical key.
export async function powerAct(envId: string, kind: unknown, id: unknown, action: unknown, confirm: unknown, who: Who, ip?: string): Promise<ActionResult> {
  if (action !== "start" && action !== "stop") throw new HttpError(400, "action must be start | stop");
  if (kind !== "host" && kind !== "database") throw new HttpError(400, "kind must be host | database");
  if (typeof id !== "string" || !id) throw new HttpError(400, "id is required");
  const env = await envInfo(envId);
  const cloud = await cloudFor(env);
  if (kind === "database" && !(await catalog(env.id)).databases.some((d) => d.id === id)) throw new HttpError(404, `no database "${id}" in ${env.id}`);
  const key = kind === "host" ? canonicalKey({ ec2: { region: env.region, id } }) : canonicalKey({ rds: { region: env.region, id } });
  try {
    const { operationId, result } = await mutate(
      { action: `${kind === "host" ? "hosts" : "databases"}.${action}`, actor: actorOf(who, ip), env: envRef(env), target: id, keys: [key], params: {} },
      async (h) => {
        let target: Parameters<typeof checkPower>[1];
        if (kind === "host") {
          invalidate(`hosts:${at(env)}`);
          const box = (await hostsRaw(env)).value.find((x) => x.id === id);
          target = { kind, state: box?.state, protected: env.protected, asg: box?.asg };
        } else {
          invalidate(`dbs:${inRegion("all", env.region)}`);
          const d = (await dbsAll(env)).value.find((x) => x.id === id);
          target = { kind, state: d?.status, protected: env.protected, aurora: d?.aurora };
        }
        const check = checkPower(action as BoxAction, target, confirm);
        if (!check.ok) throw new HttpError(check.status, check.error);
        await h.intent({ state: target.state });
        const requestId = await (kind === "host" ? cloud.hostPower(id, action as BoxAction) : cloud.dbPower(id, action as BoxAction));
        h.requestId(requestId);
        return requestId;
      },
    );
    return { ok: true, requestId: result, operationId, verification: "accepted" };
  } finally {
    invalidate(`hosts:${at(env)}`);
    invalidate(`dbs:${inRegion("all", env.region)}`);
    invalidate(`svc:${at(env)}`);
  }
}

// The audit log, with each verified-kind change's outcome (ECS changes, image deploys, scale and delete): one read of
// their operation rows per page. verify null = AWS accepted it and the sampler is still verifying.
export const auditLog = async (limit: number, env?: string): Promise<AuditEntry[]> => withVerification(await readAudit(limit, env));

export async function withVerification(rows: AuditEntry[]): Promise<AuditEntry[]> {
  const ids = [...new Set(rows.filter((r) => r.phase === "result" && r.result === "ok" && r.operationId && VERIFIED_ACTION.test(r.action)).map((r) => r.operationId!))];
  if (!ids.length) return rows;
  const ops = await (await getDb())
    .all<{ id: string; verify: string | null; error: string | null }>(`SELECT id, verify, error FROM operations WHERE id IN (${ids.map(() => "?").join(", ")})`, ids)
    .catch(() => []);
  const byId = new Map(ops.map((o) => [o.id, o]));
  return rows.map((r) => {
    const o = r.phase === "result" && r.result === "ok" && r.operationId && VERIFIED_ACTION.test(r.action) ? byId.get(r.operationId) : undefined;
    if (!o) return r;
    const v = verificationOf(o.verify);
    return { ...r, verify: v === "accepted" ? null : v, ...(v === "failed" && o.error ? { verifyDetail: o.error } : {}) };
  });
}
