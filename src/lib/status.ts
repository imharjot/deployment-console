// One precedence table turns raw signals into a state. First matching rule wins.
// Rule: never report UP while any applicable signal is failing.
import { LIMITS } from "./config.ts";
import { buildDeployments, deploymentFacts, isSteady } from "./deployments.ts";
import { shaFromTag } from "./discover.ts";
import type { Derived, Fetched, ProbeResult, RawBox, RawDeployment, RawService, RawTask, Signals, State } from "./types.ts";

// A health-check URL counts as failing from its second failure in a row.
export const probeFailing = (s: Pick<Signals, "probe">) => !!s.probe && s.probe.consecutiveFailures >= LIMITS.probeFailuresToFail;

// Capacity input (R11): when this service's running count first fell short of desired with no rollout (the sampler
// keeps it per service), and how long a shortfall may last before it degrades the service.
export interface DeriveOptions {
  shortfallSince?: number; // undefined = first sight of a shortfall (still within the grace period)
  graceMs?: number; // default LIMITS.capacityGraceMs
  startedAt?: number; // when it was first seen asked to run again after having been stopped, until it has been up
}

// ---------- stopped tasks ----------

// How a container ended, in words. 137 is any SIGKILL (also a stop that took too long), so "out of memory" is said only
// when ECS says it (OutOfMemoryError).
export function exitText(t: Pick<RawTask, "exitCode" | "stoppedReason" | "containerReason">): string | undefined {
  const code = t.exitCode === undefined ? "" : `exit ${t.exitCode}`;
  if (/OutOfMemory/i.test(`${t.containerReason ?? ""} ${t.stoppedReason ?? ""}`)) return `out of memory${code && ` (${code})`}`;
  const word: Record<number, string> = { 137: "killed", 139: "crashed, segmentation fault", 143: "terminated" };
  return t.exitCode !== undefined && word[t.exitCode] ? `${word[t.exitCode]} (${code})` : code || t.containerReason || undefined;
}

// A task that ended by itself or failed its health checks, not one that scaling, a deployment or a person stopped.
export const crashed = (t: Pick<RawTask, "stoppedAt" | "stopCode" | "stoppedReason">): boolean =>
  !!t.stoppedAt &&
  (t.stopCode === "EssentialContainerExited" ||
    /^task failed (elb|container) health checks/i.test(t.stoppedReason ?? "") ||
    (!t.stopCode && /^essential container/i.test(t.stoppedReason ?? "")));

// Why the newest stopped task stopped: "Essential container in task exited, out of memory (exit 137)".
const newestStop = (tasks: RawTask[]) =>
  tasks.filter((t) => t.stoppedAt || t.lastStatus === "STOPPED").sort((a, b) => (b.stoppedAt ?? 0) - (a.stoppedAt ?? 0))[0];
const stopText = (t: RawTask | undefined) => (t ? [t.stoppedReason, crashed(t) ? exitText(t) : undefined].filter(Boolean).join(", ") : "");

// Tasks of the version that serves that crashed in the last restartWindowMs. A rollout's own are judged with the rollout
// (failingTasks), and those of a deployment that has been replaced are history.
function restarts(svc: RawService, now: number): string | undefined {
  const serving = new Set(svc.deployments.filter((d) => d.rolloutState !== "IN_PROGRESS" && d.rolloutState !== "FAILED").map((d) => d.id));
  const recent = svc.tasks
    .filter((t) => crashed(t) && now - t.stoppedAt! < LIMITS.restartWindowMs && (!t.startedBy?.startsWith("ecs-svc/") || serving.has(t.startedBy)))
    .sort((a, b) => b.stoppedAt! - a.stoppedAt!);
  if (recent.length < LIMITS.restartsToDegrade) return undefined;
  const mins = Math.max(1, Math.ceil((now - recent[recent.length - 1].stoppedAt!) / 60_000));
  const last = exitText(recent[0]) ?? recent[0].stoppedReason;
  return `restarted ${recent.length}${recent.length >= LIMITS.stoppedTasksKept ? "+" : ""} times in ${mins} min${last ? `, last: ${last}` : ""}`;
}

// ---------- rollouts ----------

// What goes wrong with the version being rolled out, or undefined. ECS counts tasks that never got to run or failed their
// health checks (failedTasks), but starts from zero and stops counting once one has run: a task that starts and then
// crashes is only seen among the stopped tasks.
function failingTasks(svc: RawService, rollout: RawDeployment | undefined, rolloutAt: number): string | undefined {
  if (!rollout) return undefined;
  const n = svc.deployments.reduce((sum, d) => sum + (d.rolloutState === "IN_PROGRESS" ? d.failedTasks : 0), 0);
  if (n) return `${n} task${n === 1 ? "" : "s"} failed to start`;
  const died = svc.tasks.filter((t) => crashed(t) && t.startedBy === rollout.id && t.stoppedAt! >= rolloutAt);
  if (!died.length) return undefined;
  const last = newestStop(died);
  const why = exitText(last) ?? last.stoppedReason;
  return `${died.length} new task${died.length === 1 ? "" : "s"} crashed${why ? `, last: ${why}` : ""}`;
}

// The last rollout that finished, when it failed. It stands until another deployment completes; the one a rollback goes
// back to doesn't count. ECS drops a failed deployment from its list within minutes, so its events decide (deployments.ts).
export interface RolloutFailure {
  id: string;
  at: number;
  reason?: string;
  rollback: "none" | "running" | "done";
  over: boolean; // what runs now is another version: the one before it, or a newer deployment
}
export function failedRollout(svc: Pick<RawService, "name" | "deployments" | "events" | "taskDef">): RolloutFailure | undefined {
  const { deployments } = buildDeployments(svc.name, svc.events ?? [], deploymentFacts(svc), new Set(svc.deployments.map((d) => d.id)));
  const last = deployments.find((d) => d.outcome !== "running" && d.outcome !== "superseded");
  if (last?.outcome !== "failed" && last?.outcome !== "rolled back") return undefined; // completed, or nobody saw how it ended
  const primary = svc.deployments.find((d) => d.status === "PRIMARY");
  // A rollback goes back to a deployment older than the one that failed. A newer one is somebody's next attempt.
  const other = !!primary && primary.id !== last.id;
  const next = other && primary.createdAt > (last.startedAt ?? last.at);
  const back = last.outcome === "rolled back" || (other && !next);
  const rollback = !back ? "none" : next || (last.endedAt ?? last.at) > last.at || primary?.rolloutState !== "IN_PROGRESS" ? "done" : "running";
  return { id: last.id, at: last.at, ...(last.reason ? { reason: last.reason } : {}), rollback, over: next || rollback === "done" };
}

// "last rollout failed and was rolled back: tasks failed to start". When isn't in it: this text is kept until the next
// check, so an age in it would be wrong within a minute. The signal's `since` says it, on the reader's own clock.
function failureText(f: RolloutFailure): string {
  const why = f.reason ? `: ${f.reason.replace(/\.$/, "")}` : "";
  if (f.rollback === "running") return `rollout failed, rolling back${why}`;
  return `last rollout failed and was ${f.rollback === "done" ? "" : "not "}rolled back${why}`;
}

const mins = (ms: number) => Math.max(0, Math.floor(ms / 60_000));
// One that passed, with what it answered; one that failed once isn't an outage yet, and never reads as an answer.
const probeText = (p: ProbeResult) => (p.pass ? `probe ${p.status ?? 200} in ${p.ms ?? "?"}ms` : `health check failed once: ${p.error ?? (p.status ? `HTTP ${p.status}` : "no answer")}`);
// Expected to answer in a moment, but nothing does now: no alert, and no good uptime either.
const notYet = (...reasons: string[]): Derived => ({ state: "DEPLOYING", serving: false, reasons });

// The state of a service, and beside it a failed rollout that is over: that one needs a look, but says nothing about how
// the version that runs now is doing. As part of the state it would hide what goes wrong with that version later.
export function deriveState(s: Signals, now: number, o: DeriveOptions = {}): Derived {
  const failure = s.runtime.ok ? failedRollout(s.runtime.value) : undefined;
  const d = judge(s, now, o, failure);
  if (!failure?.over || d.state === "UNKNOWN" || d.state === "STOPPED" || d.state === "BOX_STOPPED") return d;
  return { ...d, signals: [{ source: "rollout", text: failureText(failure), since: failure.at }] };
}

function judge(s: Signals, now: number, o: DeriveOptions, failure: RolloutFailure | undefined): Derived {
  // 1. UNKNOWN — the runtime source (or the EC2 host behind an ECS-on-EC2 service) can't be read, or the data is stale.
  if (!s.runtime.ok) return { state: "UNKNOWN", reasons: [`runtime: ${s.runtime.error}`] };
  if (s.box && !s.box.ok) return { state: "UNKNOWN", reasons: [`box: ${s.box.error}`] };
  if (!(s.fetchedAt > 0)) return { state: "UNKNOWN", reasons: ["data freshness unknown"] };
  if (now - s.fetchedAt > LIMITS.staleMs) {
    return { state: "UNKNOWN", reasons: [`data is ${Math.round((now - s.fetchedAt) / 1000)}s old`] };
  }

  const svc = s.runtime.value;

  // 2. BOX_STOPPED — the EC2 host is not running; its services are not "down", they are parked.
  if (s.box?.ok && (!s.box.value || s.box.value.state !== "running")) {
    return { state: "BOX_STOPPED", reasons: [`box is ${s.box.value?.state ?? "missing"}`] };
  }

  // 3. STOPPED — desired 0 is intentional.
  if (svc.desired === 0) return { state: "STOPPED", reasons: ["desired count is 0"] };

  // A rollout is context, never an excuse: what serves is judged first.
  const rollout = svc.deployments.find((d) => d.rolloutState === "IN_PROGRESS");
  // A rollback goes back to a deployment created long ago: its clock starts at the failure.
  const rolloutAt = !rollout ? 0 : failure?.rollback === "running" ? failure.at : rollout.createdAt;
  const rolloutText = `rollout in progress (${mins(now - rolloutAt)}m)`;
  const failing = failingTasks(svc, rollout, rolloutAt);
  const lastStop = newestStop(svc.tasks);
  // Started again a while ago at most, after a stop or with the host it runs on, and none of its tasks crashed since.
  // (Those the host ran before it was stopped may only be reported once it is back.)
  const launched = (s.box?.ok && s.box.value?.launchedAt) || 0;
  const began = Math.max(o.startedAt ?? 0, launched);
  const start = now - began < LIMITS.deployStuckMs ? began : undefined;
  const starting = start !== undefined && !svc.tasks.some((t) => crashed(t) && t.stoppedAt! >= start && (t.startedAt ?? launched) >= launched);

  // 4. Nothing runs. Expected for a few minutes: a freshly started EC2 host whose tasks are still being placed, and a
  // rollout that stops the old task before it starts the new one. Otherwise DOWN.
  if (svc.running === 0) {
    const boxAge = now - launched;
    if (starting && boxAge < LIMITS.boxBootGraceMs) return notYet(`box started ${mins(boxAge)}m ago — ECS placing tasks`);
    const gap = now - Math.max(rolloutAt, lastStop?.stoppedAt ?? 0);
    if (rollout && !failing && gap < LIMITS.rolloutGapGraceMs) return notYet("no task running (stop-then-start)", rolloutText);
    if (starting && now - start! < LIMITS.rolloutGapGraceMs) return notYet(`starting (0/${svc.desired} running)`);
    const why = stopText(lastStop);
    const during = rollout ? ` during a rollout (${mins(now - rolloutAt)}m)${failing ? `, ${failing}` : ""}` : "";
    return { state: "DOWN", reasons: [`no running task${during}`, ...(why ? [`last stop: ${why}`] : [])] };
  }

  const running = svc.tasks.filter((t) => t.lastStatus === "RUNNING");
  const anyHealthy = running.some((t) => t.health === "HEALTHY" || !t.hasHealthcheck);
  // ECS counts running tasks but their details didn't come back (a capped or failed DescribeTasks, F29): judge by the
  // other signals and never call it "no running task".
  const detailsMissing = running.length === 0;
  // Only some of the running tasks were listed (the cluster's RUNNING listing hit its page cap, R13): the healthy ones
  // may be among those not read, so the task list can't prove that none is healthy.
  const partialTasks = svc.tasksComplete === false;
  const lbDown = (s.targets ?? []).some((tg) => tg.healthy === 0);
  const probeDown = `probe failing: ${s.probe?.error ?? `HTTP ${s.probe?.status}`}`;

  // The other half of a start or a stop-then-start rollout: the new task runs but doesn't answer yet, and no older one is
  // left. A start has no older ones, though the look that first saw it may have come after its first task. Where a rollout
  // may stop every old task first, the old one can still be listed as running when its address already fails.
  const rolling = !!rollout && now - rolloutAt < LIMITS.deployStuckMs;
  const oldServes = running.some((t) => (t.startedAt ?? 0) < rolloutAt);
  // Counted from the first new task: later ones don't make it wait longer.
  const since = Math.max(rolloutAt, start ?? 0);
  const first = Math.min(...running.map((t) => (t.startedAt && t.startedAt >= since ? t.startedAt : Infinity)));
  const settled = first < Infinity ? first : Math.max(since, lastStop?.stoppedAt ?? 0);
  const stopsFirst = svc.minHealthyPercent === 0;
  const settling = (starting || (rolling && (!oldServes || stopsFirst))) && !failing && now - settled < LIMITS.rolloutGapGraceMs;
  if (settling && !detailsMissing && (!anyHealthy || lbDown || probeFailing(s)))
    return rollout ? notYet(oldServes ? "it doesn't answer while its task is replaced (stop-then-start)" : "the new task doesn't answer yet (stop-then-start)", rolloutText) : notYet("starting: the new task doesn't answer yet");

  // 5. DOWN — the public probe fails and no task reports healthy.
  if (probeFailing(s) && !anyHealthy && !detailsMissing && !partialTasks) return { state: "DOWN", reasons: [probeDown] };

  // 6. DEGRADED — running, but something applicable is failing, or capacity has been short past the grace period. New
  // tasks that are not healthy yet are what a rollout (or scaling out) looks like while healthy ones serve.
  const counts = { desired: svc.desired, running: svc.running, pending: svc.pending, rollout: !!rollout };
  const cap = capacityState(counts, o.shortfallSince, now, o.graceMs ?? LIMITS.capacityGraceMs);
  const unreported = running.filter((t) => t.hasHealthcheck && t.health === "UNKNOWN");
  const unreportedFine = anyHealthy && (rolling || unreported.every((t) => now - (t.startedAt ?? 0) < LIMITS.capacityGraceMs));
  const reasons: string[] = [];
  if (failing) reasons.push(`rollout failing: ${failing}`);
  if (failure && !failure.over) reasons.push(failureText(failure));
  const restarted = restarts(svc, now);
  if (restarted) reasons.push(restarted);
  if (cap.state === "short") reasons.push(cap.reason!);
  if (running.some((t) => t.health === "UNHEALTHY") && !(rolling && anyHealthy)) reasons.push("container health check UNHEALTHY");
  else if (unreported.length && !unreportedFine) reasons.push("health check not reported yet");
  if (probeFailing(s)) reasons.push(probeDown);
  for (const tg of s.targets ?? []) {
    if (tg.healthy === 0 || (tg.unhealthy > 0 && !rolling)) reasons.push(`load balancer: ${tg.healthy} healthy / ${tg.unhealthy} unhealthy`);
  }
  if (rollout && !rolling) reasons.push(`rollout stuck for ${mins(now - rolloutAt)}m`);
  if (reasons.length) return { state: "DEGRADED", reasons: cap.state === "starting" ? [...reasons, cap.reason!] : reasons };

  // 7. DEPLOYING — a rollout, with healthy capacity serving meanwhile.
  if (rollout) return { state: "DEPLOYING", reasons: [rolloutText] };

  // 8. UP — a shortfall still inside its grace period keeps UP but says so ("starting (1/5 running)").
  const probeNote = s.probe ? [probeText(s.probe)] : [];
  const checked = running.some((t) => t.hasHealthcheck) || !!s.probe?.pass || !!s.targets?.length; // something says it works, not only that it runs
  const how = detailsMissing ? " (task details unavailable)" : checked ? ", healthy" : s.probe ? "" : " (no health check)";
  const head = cap.state === "starting" ? cap.reason! : `${svc.running}/${svc.desired} running${how}`;
  return { state: "UP", reasons: [head, ...(cap.state === "starting" && detailsMissing ? ["task details unavailable"] : []), ...probeNote] };
}

// ---------- databases and caches ----------

// What an RDS instance status means (AWS's status table), for the overview and the cloud map alike. Statuses during which
// the instance keeps serving are UP; ones AWS promises nothing about are in progress; one it doesn't list is unknown.
const RDS_STATE: [State, RegExp][] = [
  ["UP", /^(available|backing-up|storage-(optimization|config-upgrade|initialization)|configuring-.+)$/],
  ["DEPLOYING", /^(creating|modifying|rebooting|renaming|upgrading|starting|stopping|maintenance)$/],
  ["DEPLOYING", /^((converting|moving)-to-vpc|resetting-master-credentials|replica-patched-pending-switchover)$/],
  ["STOPPED", /^(stopped|deleting|delete-precheck)$/], // someone chose this: no alert
  ["DOWN", /^(failed|storage-full|restore-error|insufficient-capacity|upgrade-failed|incompatible-.+|inaccessible-.+)$/],
];
// The same for ElastiCache ("rebooting cluster nodes" is spelled with spaces).
const CACHE_STATE: [State, RegExp][] = [
  ["UP", /^(available|snapshotting)$/],
  ["DEPLOYING", /^(creating|modifying|rebooting.*)$/],
  ["STOPPED", /^(deleting|deleted)$/],
  ["DOWN", /^(create-failed|restore-failed|incompatible-network)$/],
];
const statusState = (table: [State, RegExp][], status: string): Derived => ({
  state: table.find(([, re]) => re.test(status))?.[0] ?? "UNKNOWN",
  reasons: [`status ${status}${status === "maintenance" ? " (it may not answer meanwhile)" : ""}`],
});
export const rdsState = (status: string): Derived => statusState(RDS_STATE, status);
export const cacheState = (status: string): Derived => statusState(CACHE_STATE, status);

// The same state as the cloud map's health; the reason only when there is something to say.
const HEALTH = {
  UP: "ok", DEGRADED: "warning", DEPLOYING: "warning", DOWN: "error", STOPPED: "stopped", BOX_STOPPED: "stopped", UNKNOWN: "unknown",
} as const;
export function stateHealth(d: Derived): { health: (typeof HEALTH)[State]; healthReason?: string } {
  return { health: HEALTH[d.state], ...(d.reasons[0] && d.reasons[0] !== "status available" ? { healthReason: d.reasons[0] } : {}) };
}

// A docker compose workload (console.config.json `workloads`) on its env's EC2 box. AWS can't see the containers, so
// the box decides first, then the workload's health check, as a service's: failing from the second time in a row, and not
// while its box has only just started. Without one, a running box is all there is to go on.
export function deriveWorkloadState(box: Fetched<RawBox | null>, probe?: ProbeResult, now = Date.now()): Derived {
  if (!box.ok) return { state: "UNKNOWN", reasons: [`box: ${box.error}`] };
  if (box.value?.state !== "running") return { state: "BOX_STOPPED", reasons: [`box is ${box.value?.state ?? "missing"}`] };
  if (!probe) return { state: "UP", reasons: ["box running · no health check (docker compose containers aren't visible to AWS)"] };
  if (!probeFailing({ probe })) return { state: "UP", reasons: [probeText(probe)] };
  const age = now - (box.value.launchedAt ?? 0);
  if (age < LIMITS.boxBootGraceMs) return notYet(`box started ${mins(age)}m ago — doesn't answer yet`);
  return { state: "DOWN", reasons: [`probe failing: ${probe.error ?? `HTTP ${probe.status}`}`] };
}

export const emptySummary = (): Record<State, number> => ({
  UP: 0,
  DEGRADED: 0,
  DOWN: 0,
  DEPLOYING: 0,
  STOPPED: 0,
  BOX_STOPPED: 0,
  UNKNOWN: 0,
});

// Worst-first ordering, for sorting and for the env's headline state.
export const STATE_RANK: Record<State, number> = {
  DOWN: 0,
  UNKNOWN: 1,
  DEGRADED: 2,
  DEPLOYING: 3,
  BOX_STOPPED: 4,
  STOPPED: 5,
  UP: 6,
};

// Image tag → git sha when the tag carries one ("staging-<sha>", "<sha>", "v2-<sha>"). Moving tags and digests → no sha.
export function parseImage(image: string): { tag: string; sha?: string } {
  const at = image.indexOf("@");
  if (at >= 0) return { tag: image.slice(at + 1) };
  const colon = image.lastIndexOf(":");
  const slash = image.lastIndexOf("/");
  const tag = colon > slash ? image.slice(colon + 1) : "latest";
  const sha = shaFromTag(tag);
  return sha ? { tag, sha } : { tag };
}

export const touchesMigrations = (files: string[], paths: string[]) =>
  paths.length > 0 && files.some((f) => paths.some((p) => f.startsWith(p)));

// ---------- load balancer target groups (F01) ----------

export interface TgInput {
  arn: string;
  name?: string;
  healthy: number;
  unhealthy: number;
  initial?: number;
  draining?: number;
  desired?: number; // sum of the desired counts of the ECS services attached; undefined = unknown, treated as > 0
  deploying?: boolean; // its service is DEPLOYING: targets that don't answer yet are expected, not a failure
}

export interface TgHealth {
  state: "UP" | "DEGRADED" | "DOWN" | "DEPLOYING" | "STOPPED";
  active: number; // groups that are not idle
  bad: number; // active groups with an unhealthy target or no healthy one, unless that is expected
  idle: { arn: string; name?: string }[];
  reason: string;
}

const tgName = (g: { arn: string; name?: string }) => g.name ?? g.arn.match(/targetgroup\/([^/]+)/)?.[1] ?? g.arn;

// A group with no targets at all whose services are scaled to 0 is idle (parked), not down. Every other group needs
// a healthy target and no unhealthy one; registering (initial) targets alone are not healthy yet. DOWN only when no
// group has a healthy target: one that serves with fewer targets is degraded.
export function targetGroupsHealth(groups: TgInput[]): TgHealth {
  const idle: { arn: string; name?: string }[] = [];
  let active = 0;
  let bad = 0;
  let dead = 0;
  const moving: string[] = [];
  const weak: string[] = [];
  for (const g of groups) {
    const targets = g.healthy + g.unhealthy + (g.initial ?? 0) + (g.draining ?? 0);
    if (targets === 0 && g.desired === 0) {
      idle.push(g.name !== undefined ? { arn: g.arn, name: g.name } : { arn: g.arn });
      continue;
    }
    active++;
    if (g.unhealthy === 0 && g.healthy > 0) continue;
    if (g.deploying) {
      moving.push(g.healthy ? `${tgName(g)}: a new target doesn't answer yet` : `${tgName(g)}: no new target answers yet`);
      continue;
    }
    bad++;
    if (g.healthy === 0) dead++;
    else weak.push(`${tgName(g)}: ${g.unhealthy} of ${targets} targets unhealthy`);
  }
  const state = active === 0 ? "STOPPED" : bad ? (dead === active ? "DOWN" : "DEGRADED") : moving.length ? "DEPLOYING" : "UP";
  const notes = [...moving, ...weak].map((n) => ` · ${n}`).join("");
  const idleNote = idle.length ? `${idle.map(tgName).join(", ")} idle (service scaled to 0)` : "";
  const reason =
    active === 0
      ? idleNote || "no target groups"
      : `${active - bad - moving.length}/${active} active target group${active === 1 ? "" : "s"} healthy` +
        `${notes}${idleNote ? ` · ${idleNote}` : ""}`;
  return { state, active, bad, idle, reason };
}

export function tgHealthToResource(r: TgHealth): { health: "ok" | "warning" | "error"; reason: string } {
  const health = r.state === "DOWN" ? "error" : r.state === "DEGRADED" ? "warning" : "ok";
  return { health, reason: r.reason };
}

// ---------- capacity (R11) ----------

// How long a service has had fewer tasks than it should: since the first look that saw it, kept from look to look.
export interface Shortfall { since: number; desired: number; at: number } // desired, at: of the last look
// `was`: the last look's. undefined: it isn't short (a rollout has its own clock). Two short looks are one shortfall unless
// the service was full in between: it has as many tasks now as it should have had then, or ECS said so. When nobody
// looked for longer than `maxGapMs` that isn't known, so a new one begins; one that had lasted already isn't over by that.
export function shortfallOf(was: Shortfall | undefined, s: Pick<RawService, "desired" | "running" | "deployments" | "events">, at: number, maxGapMs: number): Shortfall | undefined {
  if (s.desired <= 0 || s.running >= s.desired || s.deployments.some((d) => d.rolloutState === "IN_PROGRESS")) return undefined;
  const unseen = !!was && at - was.at > maxGapMs && was.at - was.since < LIMITS.capacityGraceMs;
  const another = !was || unseen || s.running >= was.desired || s.events?.some((e) => e.at > was.since && isSteady(e.message));
  return { since: another ? at : was.since, desired: s.desired, at: Math.max(at, was?.at ?? 0) };
}

// running < desired with no rollout: a bounded start-up grace ("starting"), then a shortfall ("short") that degrades
// the service even while the remaining tasks are healthy, because redundancy or scale is lost.
export function capacityState(
  svc: { desired: number; running: number; pending: number; rollout: boolean },
  shortfallSince: number | undefined,
  now: number,
  graceMs: number,
): { state: "ok" | "starting" | "short"; reason?: string } {
  if (svc.desired <= 0 || svc.running >= svc.desired) return { state: "ok" };
  const counts = `${svc.running}/${svc.desired} running`;
  if (svc.rollout) return { state: "starting", reason: `starting (${counts}, rollout in progress)` };
  const since = shortfallSince ?? now;
  const age = Math.max(0, now - since);
  if (age < graceMs) return { state: "starting", reason: `starting (${counts})` };
  const mins = Math.floor(age / 60_000);
  return { state: "short", reason: `${counts}${svc.pending > 0 ? ` · ${svc.pending} pending` : ""} for ${mins} min` };
}
