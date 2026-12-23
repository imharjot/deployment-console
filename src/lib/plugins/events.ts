// Console events: what the console tells integrations about, and the pure routing rules (subscription + env filter,
// flapping suppression, CI failure detection). Delivery itself lives in src/lib/server/events.ts.
import type { State } from "../types.ts";

type Base = { at: number; url: string /* deep link into the console */ };
export type ServiceEventType = "service.down" | "service.degraded" | "service.recovered";
export type ConsoleEvent =
  | (Base & { type: ServiceEventType; env: string; envLabel: string; protected: boolean; key: string; name: string; state: State; previous: State; reasons: string[]; since?: number /* recovered: when the problem began */ })
  | (Base & { type: "action"; env: string; envLabel: string; protected: boolean; target: string; action: string; actor: string; reason?: string; result: "ok" | "error"; detail?: string })
  // env/protected are set when the branch deploys to a known env, so env filters can apply to CI too.
  | (Base & { type: "ci.failed"; repo: string; branch: string; workflow: string; title: string; sha: string; actor: string; runId?: number; attempt?: number; runUrl?: string; env?: string; protected?: boolean })
  // Agent platform (wave C), delivered through the agent outbox (src/lib/server/agents/outbox.ts) so a failed
  // notification is retried without repeating anything the agent did.
  | (Base & { type: "agent.approval_needed"; runId: string; runTitle?: string; op: string; summary: string; env?: string; envLabel?: string; protected?: boolean; approvalId: string; requestedFor: string; expiresAt?: number })
  | (Base & { type: "agent.run_finished" | "agent.run_failed"; runId: string; title: string; kind: string; by?: string; error?: string })
  | (Base & { type: "test"; message: string });

export type EventType = ConsoleEvent["type"];
// Subscribable types, in UI order ("test" is always delivered when an admin asks for it).
export const EVENT_TYPES = [
  "service.down", "service.degraded", "service.recovered", "action", "ci.failed", "agent.approval_needed", "agent.run_finished", "agent.run_failed",
] as const satisfies readonly EventType[];
export const EVENT_LABELS: Record<EventType, string> = {
  "service.down": "Service down",
  "service.degraded": "Service degraded",
  "service.recovered": "Service recovered",
  action: "Console actions",
  "ci.failed": "CI failures",
  "agent.approval_needed": "Agent approval requests",
  "agent.run_finished": "Agent runs finished",
  "agent.run_failed": "Agent runs failed",
  test: "Test",
};

export type EnvFilter = "all" | "protected" | string[];
export interface Subscription {
  types: EventType[];
  envs: EnvFilter;
}
export const DEFAULT_SUBSCRIPTION: Subscription = { types: ["service.down", "service.recovered", "ci.failed"], envs: "all" };

const envOfEvent = (e: ConsoleEvent): { env?: string; protected?: boolean } => ("env" in e ? { env: e.env, protected: e.protected } : {});

export function matches(sub: Subscription, e: ConsoleEvent): boolean {
  if (e.type === "test") return true;
  if (!sub.types.includes(e.type)) return false;
  if (sub.envs === "all") return true;
  const { env, protected: prot } = envOfEvent(e);
  if (!env) return false; // CI on a branch no env deploys from: only "all" wants it
  return sub.envs === "protected" ? !!prot : sub.envs.includes(env);
}

// The same key within a minute is the same news (a service flapping, a watcher double-firing).
export function eventKey(e: ConsoleEvent): string {
  switch (e.type) {
    case "service.down":
    case "service.degraded":
    case "service.recovered":
      return `${e.type}:${e.env}:${e.key}`;
    case "action":
      return `action:${e.env}:${e.target}:${e.action}:${e.result}:${e.at}`;
    case "ci.failed":
      return `ci.failed:${e.repo}:${e.runId ?? e.sha}:${e.attempt ?? 1}`;
    case "agent.approval_needed":
      return `agent.approval_needed:${e.approvalId}`;
    case "agent.run_finished":
    case "agent.run_failed":
      return `${e.type}:${e.runId}`;
    case "test":
      return `test:${e.at}`;
  }
}

// How bad what was said of a resource is; a recovery, or nothing, is no problem.
const BAD: Partial<Record<EventType, number>> = { "service.degraded": 1, "service.down": 2 };

// Decides whether an integration gets an event now, so that a flapping service doesn't flood a channel and the last
// message about it still says how it is. 0: send it. More: the same news went out less than a minute ago, but something
// else was said since; ask again in so many ms (`again`) with what is true by then. undefined: nothing to add.
// `reached`: the worst that was said of the incident before this event, and whether the integration subscribes to it: what
// it was told, as long as this process hasn't told it anything itself (it was restarted). None: the event begins an
// incident. Within one, a problem is only news when it is worse than what the integration believes, and a recovery only to
// who was told of the problem.
export function createGate(windowMs = 60_000) {
  const sent = new Map<string, number>(); // integration + news → when
  const last = new Map<string, EventType>(); // integration + resource → the last thing said about its state
  const waiting = new Map<string, number>(); // integration + resource → when somebody asks again
  return (integration: string, e: ConsoleEvent, now = Date.now(), again = false, reached?: { type: EventType; heard: boolean }): number | undefined => {
    if (sent.size > 5_000) for (const [k, t] of sent) if (now - t >= windowMs) sent.delete(k);
    const news = `${integration}\u0000${eventKey(e)}`;
    const about = "key" in e ? `${integration}\u0000${e.env}\u0000${e.key}` : undefined;
    if (about && again) waiting.delete(about);
    if (about) {
      const believed = BAD[last.get(about) ?? (reached?.heard ? reached.type : "service.recovered")] ?? 0;
      if (e.type === "service.recovered" ? !believed : (again || reached) && believed >= BAD[e.type]!) return undefined;
    }
    const wait = (sent.get(news) ?? -Infinity) + windowMs - now;
    if (about && last.get(about) === e.type && (again || wait > 0)) return undefined;
    if (wait > 0) {
      if (!about || (waiting.get(about) ?? 0) > now) return undefined;
      waiting.set(about, now + wait);
      return wait;
    }
    sent.set(news, now);
    if (about) last.set(about, e.type);
    return 0;
  };
}

export interface RoutableIntegration {
  id: string;
  enabled: boolean;
  capabilities: readonly string[];
  subscription: Subscription;
}
export const route = <T extends RoutableIntegration>(integrations: T[], e: ConsoleEvent): T[] =>
  integrations.filter((i) => i.enabled && i.capabilities.includes("notify") && matches(i.subscription, e));

export function parseSubscription(v: unknown): Subscription {
  const o = (v && typeof v === "object" ? v : {}) as { types?: unknown; envs?: unknown };
  const types = Array.isArray(o.types) ? (o.types.filter((t) => (EVENT_TYPES as readonly string[]).includes(t as string)) as EventType[]) : DEFAULT_SUBSCRIPTION.types;
  const envs: EnvFilter =
    o.envs === "protected" ? "protected" : Array.isArray(o.envs) ? o.envs.filter((x): x is string => typeof x === "string" && /^[a-z0-9][a-z0-9-]{0,62}$/.test(x)) : "all";
  return { types: [...new Set(types)], envs };
}

// ---------- rendering (shared by Slack, logs and delivery records) ----------

export type Tone = "bad" | "warn" | "ok" | "info";
export interface Described {
  tone: Tone;
  title: string;
  fields: [label: string, value: string][];
  links: { label: string; url: string }[];
}

// "under a minute", "12 min", "3 h 5 min".
const lasted = (ms: number) => {
  const m = Math.floor(ms / 60_000);
  return m < 1 ? "under a minute" : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ""}`;
};

export function describe(e: ConsoleEvent): Described {
  const open = { label: "Open in console", url: e.url };
  switch (e.type) {
    case "service.down":
    case "service.degraded":
    case "service.recovered": {
      const verb = e.type === "service.down" ? "is down" : e.type === "service.degraded" ? "is degraded" : "recovered";
      const fields: Described["fields"] = [["Environment", e.envLabel], ["Service", e.name], ["State", `${e.previous} → ${e.state}`]];
      if (e.since !== undefined) fields.push(["Lasted", lasted(e.at - e.since)]);
      if (e.reasons.length) fields.push(["Reason", e.reasons.slice(0, 3).join("; ")]);
      return { tone: e.type === "service.down" ? "bad" : e.type === "service.degraded" ? "warn" : "ok", title: `${e.name} ${verb} in ${e.envLabel}`, fields, links: [open] };
    }
    case "action": {
      const fields: Described["fields"] = [["Environment", e.envLabel], ["Target", e.target], ["By", e.actor]];
      if (e.reason) fields.push(["Reason", e.reason]);
      if (e.result === "error" && e.detail) fields.push(["Error", e.detail]);
      return { tone: e.result === "error" ? "bad" : "info", title: `${e.action} ${e.target} in ${e.envLabel}${e.result === "error" ? " failed" : ""}`, fields, links: [open] };
    }
    case "ci.failed": {
      const fields: Described["fields"] = [["Repository", e.repo], ["Workflow", e.workflow], ["Branch", e.branch], ["Commit", e.sha.slice(0, 7)], ["By", e.actor]];
      const links = e.runUrl ? [open, { label: "View run", url: e.runUrl }] : [open];
      return { tone: "bad", title: `CI failed: ${e.title}`, fields, links };
    }
    case "agent.approval_needed": {
      const fields: Described["fields"] = [["Change", e.summary], ["Operation", e.op], ["Agent acts for", e.requestedFor]];
      if (e.envLabel ?? e.env) fields.push(["Environment", `${e.envLabel ?? e.env}${e.protected ? " (protected)" : ""}`]);
      if (e.runTitle) fields.push(["Run", e.runTitle]);
      // The request lapses unanswered: say until when (UTC, to the minute).
      if (e.expiresAt && Number.isFinite(e.expiresAt)) fields.push(["Expires", `${new Date(e.expiresAt).toISOString().slice(0, 16).replace("T", " ")} UTC`]);
      return { tone: "warn", title: `An agent asks to: ${e.summary}`, fields, links: [{ label: "Review in console", url: e.url }] };
    }
    case "agent.run_finished":
    case "agent.run_failed": {
      const fields: Described["fields"] = [["Run", e.title], ["Kind", e.kind]];
      if (e.by) fields.push(["For", e.by]);
      if (e.error) fields.push(["Error", e.error]);
      return { tone: e.type === "agent.run_failed" ? "bad" : "ok", title: `Agent run ${e.type === "agent.run_failed" ? "failed" : "finished"}: ${e.title}`, fields, links: [open] };
    }
    case "test":
      return { tone: "info", title: "Test notification from the deployment console", fields: [["Message", e.message]], links: [open] };
  }
}

// ---------- CI watcher ----------

export interface CiRunLike {
  id: number;
  status: string;
  conclusion: string | null;
  updatedAt: string;
}
type CiRunFull = CiRunLike & { repo: string; branch: string; workflow: string; title: string; sha: string; actor: string; attempt: number; url: string };
const FAILED = new Set(["failure", "timed_out", "startup_failure"]);

// Runs that completed as failed strictly after the high-water mark (ms), plus the new mark.
// The mark only moves forward over completed runs, so a restart never re-announces what it already saw.
export function newFailures<T extends CiRunLike>(runs: T[], hwm: number): { failed: T[]; hwm: number } {
  let next = hwm;
  const failed: T[] = [];
  for (const r of runs) {
    if (r.status !== "completed") continue;
    const t = Date.parse(r.updatedAt);
    if (!Number.isFinite(t) || t <= hwm) continue;
    next = Math.max(next, t);
    if (r.conclusion && FAILED.has(r.conclusion)) failed.push(r);
  }
  return { failed, hwm: next };
}

// env/protected come from the env that deploys this branch, so env filters apply to CI too.
export function ciFailedEvent(run: CiRunFull, envs: { id: string; protected: boolean; branch?: string }[], consoleUrl: string): ConsoleEvent {
  const env = envs.find((x) => x.branch && x.branch === run.branch);
  return {
    type: "ci.failed", at: Date.parse(run.updatedAt) || Date.now(), url: consoleUrl,
    repo: run.repo, branch: run.branch, workflow: run.workflow, title: run.title, sha: run.sha, actor: run.actor,
    runId: run.id, attempt: run.attempt, runUrl: run.url, env: env?.id, protected: env?.protected,
  };
}
