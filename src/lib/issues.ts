// What needs attention, in one list for the header, the incident view, dashboards and agents: resources whose state is
// bad or can't be read, CloudWatch alarms that fire, requests that fail, a rollout that failed, and hosts that never joined their cluster. Pure:
// src/lib/server/console.ts gathers what goes in.
import { alarmResults, conditionOf, type AlarmsInput, type RawCompositeAlarm, type RawMetricAlarm } from "./inventory/alarms.ts";
import { STATE_RANK } from "./status.ts";
import type { EnvInfo, EnvOverview, Issue, ResourceSignal, ResourceView, State } from "./types.ts";

// ---------- alarms ----------

// One alarm in ALARM: what it says, since when, and the inventory references of what it watches.
export interface FiringAlarm {
  arn: string;
  name: string;
  region: string;
  text: string; // "alarm pg-cpu-high: CPUUtilization > 80"
  since?: number;
  watches: string[];
}

// The alarms that fire, through the cloud map's own rules for what an alarm watches. Scaling alarms are left out: target
// tracking keeps one in ALARM whenever load is low.
export interface AlarmsRead { metric: RawMetricAlarm[]; composite: RawCompositeAlarm[] }
export function firingAlarms(i: Pick<AlarmsInput, "region" | "accountId" | "home" | "now" | "targetGroups"> & AlarmsRead): FiringAlarm[] {
  const raw = new Map<string | undefined, RawMetricAlarm | RawCompositeAlarm>([...i.metric, ...i.composite].map((a) => [a.AlarmName, a]));
  const composite = new Set(i.composite.map((a) => a.AlarmName));
  const { resources, links } = alarmResults(i);
  return resources
    .filter((r) => r.facts?.alarmState === "ALARM" && !r.facts.scaling)
    .map((r) => {
      const a = raw.get(r.name);
      const at = a?.StateTransitionedTimestamp ?? a?.StateUpdatedTimestamp;
      const since = at === undefined ? NaN : new Date(at).getTime();
      return {
        arn: r.key, name: r.name, region: r.region, text: `alarm ${r.name}${a && !composite.has(r.name) ? `: ${conditionOf(a)}` : ""}`,
        ...(Number.isFinite(since) ? { since } : {}),
        watches: links.filter((l) => l.from === r.key && l.kind === "monitors").map((l) => l.to),
      };
    });
}

const sinceOf = (at: number | undefined) => (at !== undefined ? { since: at } : {});
export const alarmSignal = (a: FiringAlarm): ResourceSignal => ({ source: "alarm", text: a.text, ...sinceOf(a.since) });

// ---------- the list ----------

export interface EnvLook {
  env: Pick<EnvInfo, "id" | "label" | "protected">;
  status: { stale: boolean; reason?: string; sampledAt?: number };
  overview?: Pick<EnvOverview, "services" | "infra">;
}
export interface HostProblem { env: string; id: string; reason: string; at: number }

const PROBLEM = new Set<State>(["DOWN", "DEGRADED", "UNKNOWN"]);

// Worst first, protected environments before others; what couldn't be read comes last, since nobody knows it is broken.
// An environment nobody has looked at lately is one entry, never its last known states. `loose`: alarms on something no
// environment shows. `began`: when a resource's state began.
type Began = Pick<Issue, "since" | "seenSince">;
export function buildIssues(looks: EnvLook[], hosts: HostProblem[], loose: FiringAlarm[], began: (env: string, key: string) => Began): Issue[] {
  const out: Issue[] = [];
  const envOf = (e: EnvLook["env"]) => ({ env: e.id, envLabel: e.label, protected: e.protected });
  for (const { env: e, status, overview: o } of looks) {
    const at = envOf(e);
    if (status.stale) {
      const reasons = [status.reason ?? "not checked lately"];
      out.push({ ...at, key: "env", kind: "env", name: e.label, state: "UNKNOWN", source: "state", reasons, ...sinceOf(status.sampledAt) });
      continue;
    }
    for (const r of o ? [...o.services, ...o.infra] : []) {
      const i = issueOf(r, () => began(e.id, r.key));
      if (i) out.push({ ...at, ...i });
    }
  }
  for (const h of hosts) {
    const e = looks.find((x) => x.env.id === h.env)?.env;
    if (e) out.push({ ...envOf(e), key: `box:${h.id}`, kind: "box", name: h.id, state: "DEGRADED", source: "state", reasons: [h.reason], since: h.at });
  }
  for (const a of loose) {
    const nowhere = { env: "", envLabel: a.region, protected: false, href: `/map?r=${encodeURIComponent(a.arn)}` };
    out.push({ ...nowhere, key: a.arn, kind: "alarm", name: a.name, state: "DEGRADED", source: "alarm", reasons: [a.text], ...sinceOf(a.since) });
  }
  const rank = (i: Issue) => [i.state === "UNKNOWN" ? 1 : 0, i.protected ? 0 : 1, STATE_RANK[i.state]];
  return out.sort((a, b) => rank(a).map((x, k) => x - rank(b)[k]).find((d) => d) ?? 0);
}

// One entry per resource: its bad state first, then whatever else points at it. A resource that is up while an alarm
// fires is an issue of that alarm; its state stays what it is.
function issueOf(r: ResourceView, began: () => Began): Omit<Issue, "env" | "envLabel" | "protected"> | undefined {
  const signals = r.signals ?? [];
  const texts = signals.map((s) => s.text);
  const what = { key: r.key, kind: r.kind, name: r.name };
  if (PROBLEM.has(r.state)) return { ...what, state: r.state, source: "state", reasons: [...r.reasons, ...texts], ...began() };
  if (!signals.length) return undefined;
  return { ...what, state: "DEGRADED", source: signals[0].source, reasons: texts, ...sinceOf(signals[0].since) };
}
