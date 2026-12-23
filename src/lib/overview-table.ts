// What the Overview's tables show and in which order. Pure: src/components/overview/tables.tsx draws it, and
// GET /api/overview/requests answers with requestsByResource().
import { sig3 } from "./observe-rules.ts";
import { focusPerformance } from "./perf.ts";
import type { ActionSpec, Performance, PerfRow, ResourceRequests, ResourceView, State } from "./types.ts";

// Down first; what couldn't be read after what is known to be broken; what someone stopped last.
const RANK: Record<State, number> = { DOWN: 0, DEGRADED: 1, UNKNOWN: 3, DEPLOYING: 4, UP: 5, BOX_STOPPED: 6, STOPPED: 7 };
const SIGNALLED = 2; // up, but an alarm fires or its requests fail
const rank = (r: ResourceView) => (r.signals?.length ? Math.min(RANK[r.state], SIGNALLED) : RANK[r.state]);

// Something is wrong with it, or the console can't tell: its row says what.
export const needsLook = (r: ResourceView) => rank(r) <= RANK.UNKNOWN;

// Worst first, then the apps before what supports them (a proxy, a cache in a container), then the name.
export const byAttention = (list: readonly ResourceView[]): ResourceView[] =>
  [...list].sort((a, b) => rank(a) - rank(b) || Number(!!a.infra) - Number(!!b.infra) || a.name.localeCompare(b.name));

// Hosts, databases, caches, then the load balancer, each group worst first; what needs a look comes before all of them.
const KIND_ORDER: ResourceView["kind"][] = ["box", "database", "cache", "loadbalancer", "external"];
export const infraOrder = (list: readonly ResourceView[]): ResourceView[] =>
  byAttention(list).sort((a, b) => Number(needsLook(b)) - Number(needsLook(a)) || KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));

// The one action a row offers: Restart, or whichever of start and stop its state allows. When none can be done, the first
// of them, so that the button says why. undefined: nothing to act on (a cache, the console's own service).
export function mainAction(r: Pick<ResourceView, "actions">): ActionSpec | undefined {
  const offered = (["restart", "start", "boxStop", "boxStart"] as const).flatMap((n) => r.actions.find((a) => a.name === n) ?? []);
  return offered.find((a) => a.enabled) ?? offered[0];
}

// What a service runs: the commit in its image's tag, else the task definition's revision.
export function versionOf(r: Pick<ResourceView, "sha" | "stats">): { text: string; rev?: string } | undefined {
  const rev = r.stats.find((s) => s.label === "rev" && /^\d+$/.test(s.value))?.value;
  const text = r.sha ? r.sha.slice(0, 7) : rev && `rev ${rev}`;
  return text ? { text, ...(rev ? { rev } : {}) } : undefined;
}

// "56%" of "56% of 384 MiB".
export const percentOf = (r: Pick<ResourceView, "trends">, label: string) =>
  r.trends?.find((t) => t.label === label)?.value.match(/^\S+%/)?.[0];

// What a host or data store is, in one line. The load balancer's stats have its rate of the last minutes, in another unit;
// it is left out where the hour's rate stands beside it.
export const factsOf = (r: Pick<ResourceView, "stats">, measured: boolean) =>
  r.stats.filter((s) => !measured || (s.label !== "rps" && s.label !== "req/min")).map((s) => `${s.value} ${s.label}`.trim()).join(" · ");

// The numbers a row shows of the requests in a window, by resource key.
export function requestsByResource(p: Performance): Record<string, ResourceRequests> {
  if (p.source === "none") return {};
  const numbers = (r: PerfRow): ResourceRequests => ({
    perMin: r.rps === null ? null : sig3(r.rps * 60), errPct: r.errPct, errors: r.errors5xx, p99: r.p99,
  });
  const keys = [...new Set(p.targets.flatMap((t) => t.resource ?? []))];
  return Object.fromEntries([
    ...keys.map((k) => [k, numbers(focusPerformance(p, k)!.total)] as const),
    ...(p.source === "alb" ? [["loadbalancer:alb", { ...numbers(p.total), ...(p.total.elb5xx === undefined ? {} : { elb5xx: p.total.elb5xx }) }] as const] : []),
  ]);
}

export type OverviewView = "table" | "map";
// The view a browser remembers; "grid" was the cards the table replaced.
export const savedView = (saved: string | null): OverviewView => (saved === "map" ? "map" : "table");
