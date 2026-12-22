// What the cloud map shows for a set of filters. Pure (tested in filter.test.ts); the page runs it on every change.
//
// - env: "all", an environment id, or SHARED (resources no environment claims). A single environment also brings in
//   the shared resources wired to it (the logs bucket, the DNS zone), so its dependencies stay on the map.
// - region: "all" or one region. Like an environment, a region brings in the global and region-less resources wired
//   to it (CloudFront, Route 53, IAM roles), and the references to other accounts or regions it names (R14).
// - layers: the support layers that are switched on (network, security, monitoring, delivery, other services). Flow
//   categories are always drawn; hidden rows (AWS-managed keys, service roles, table-only types) never are. A search,
//   "idle only", "problems only" and a kind picked by name ask for something in particular: they show it on or off.
// - kinds: the kinds to show (null = every kind of the layers that are on).
// - idle / problems: only idle resources / only resources whose health is warning or error.
// - q: words that must all appear in the name, key, kind, service, tags, endpoints or aliases. Matches are shown with
//   their direct neighbours (from the filtered set) as context.
// - edgeConfidence: which connections to draw (CONFIDENCES in the inventory types; null = all).
// All resources (table-rules.ts) filters with the same inScope() and passes(), so any of the last three gives the same
// resources on both pages. The table has no layers: it lists every layer, and the hidden rows.
// Pass-through: a Cloud Map service, VPC endpoint, NAT gateway or RDS proxy that sits between two resources on the map
// becomes a label on a joined connection ("via acme-production-pg-proxy") instead of a node — unless its own layer is
// on, it has a problem, or it matches the search.
import { DEFAULT_LAYERS } from "../../lib/inventory/layout.ts";
import {
  CONFIDENCES, SUPPORT_ORDER, categoryOf, confidenceRank, isSupport, kindLabelOf, serviceOf, type Confidence, type Edge, type Layer,
  type Resource, type ResourceKind,
} from "../../lib/inventory/types.ts";

export const SHARED = "__shared";
export const PASS_THROUGH: ReadonlySet<ResourceKind> = new Set<ResourceKind>(["cloudmap-service", "vpc-endpoint", "nat-gateway", "rds-proxy"]);
const VIA_PAIRS_MAX = 200; // joined connections per pass-through resource

export interface MapFilters {
  env: string;
  kinds: ReadonlySet<ResourceKind> | null;
  q: string;
  idle: boolean;
  problems: boolean;
  region: string; // "all" or a region code
  layers: ReadonlySet<Layer>; // support layers that are on
  edgeConfidence: ReadonlySet<Confidence> | null; // null = every connection
}

export const DEFAULT_FILTERS: MapFilters = { env: "all", kinds: null, q: "", idle: false, problems: false, region: "all", layers: new Set(DEFAULT_LAYERS), edgeConfidence: null };

export const isProblemResource = (r: Pick<Resource, "health">) => r.health === "error" || r.health === "warning";
// R14: a resource another account or region owns, named in configuration here.
export const isRemote = (r: Pick<Resource, "source" | "facts">) => r.source === "reference" || r.facts?.remote === true;
export const REMOTE_TEXT = "referenced — not in this account/region";

// Lower-case text a resource can be found by.
export function haystack(r: Resource): string {
  const tags = Object.entries(r.tags ?? {}).map(([k, v]) => `${k}=${v}`);
  return [r.name, r.key, r.kind, kindLabelOf(r), serviceOf(r), r.resourceType ?? "", r.env ?? "", r.region ?? "", ...tags, ...(r.endpoints ?? []), ...(r.aliases ?? [])].join("\n").toLowerCase();
}

export function matchesQuery(r: Resource, q: string, hay = haystack(r)): boolean {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  return words.every((w) => hay.includes(w));
}

// What a filter asks of one resource, wherever it lives: its kind (or, for a generic row, its AWS type), idle,
// a problem, and every word of the search.
export type RowFilter = Pick<MapFilters, "idle" | "problems" | "q"> & { kinds: ReadonlySet<string> | null };
export function passes(r: Resource, f: RowFilter, hay?: string): boolean {
  return (
    (!f.kinds || f.kinds.has(r.kind) || (!!r.resourceType && f.kinds.has(r.resourceType))) &&
    (!f.idle || !!r.idle) &&
    (!f.problems || isProblemResource(r)) &&
    (!f.q.trim() || matchesQuery(r, f.q, hay))
  );
}

const isGlobal = (r: Pick<Resource, "region">) => !r.region || r.region === "global";

// Resource key → the keys it shares a connection with.
function neighbours(resources: readonly Resource[], edges: readonly Edge[]): Map<string, string[]> {
  const known = new Set(resources.map((r) => r.key));
  const m = new Map<string, string[]>();
  for (const e of edges) {
    if (!known.has(e.from) || !known.has(e.to)) continue;
    (m.get(e.from) ?? m.set(e.from, []).get(e.from)!).push(e.to);
    (m.get(e.to) ?? m.set(e.to, []).get(e.to)!).push(e.from);
  }
  return m;
}

// The resources of one region (with the global ones wired to it) and one environment (with the shared ones wired to
// it), hidden rows included. Hidden rows never pull another resource in: the map doesn't know them.
export function inScope(resources: readonly Resource[], edges: readonly Edge[], f: Pick<MapFilters, "env" | "region">): readonly Resource[] {
  if (f.region === "all" && (f.env === "all" || f.env === SHARED)) return f.env === "all" ? resources : resources.filter((r) => !r.env);
  const nbrs = neighbours(resources, edges);
  const around = (list: readonly Resource[], own: (r: Resource) => boolean, joins: (r: Resource) => boolean) => {
    const keep = new Set<string>();
    for (const r of list) if (!r.hidden && own(r)) for (const n of nbrs.get(r.key) ?? []) keep.add(n);
    return list.filter((r) => own(r) || (keep.has(r.key) && joins(r)));
  };
  const inRegion = f.region === "all" ? resources : around(resources, (r) => r.region === f.region, (r) => isGlobal(r) || isRemote(r));
  if (f.env === "all") return inRegion;
  if (f.env === SHARED) return inRegion.filter((r) => !r.env);
  return around(inRegion, (r) => r.env === f.env, (r) => !r.env);
}

export interface Filtered {
  resources: Resource[]; // what the map draws as nodes
  listed: Resource[]; // the same, with the pass-through resources drawn as labels: what the map's count and list show
  edges: Edge[]; // edges between them (after the confidence filter), plus joined pass-through connections
  matches: Set<string> | null; // search hits (null = no search)
  context: Set<string>; // shown only as a search hit's neighbour
  kindCounts: Map<ResourceKind, number>; // per kind, of what env, region and layers let through (for the kind picker)
  layerCounts: Map<Layer, number>; // per support layer, within the env and region filters (for the layers popover)
  confidenceCounts: Record<Confidence, number>; // connections between drawn resources, before the confidence filter
  idleCount: number; // within env, region and kinds, on every layer
  problemCount: number;
  hiddenMatches: number; // search hits the map never draws (All resources lists them)
  passThrough: Set<string>; // resources drawn as "via" labels instead of nodes
}

export function applyFilters(resources: readonly Resource[], edges: readonly Edge[], f: MapFilters, hay?: Map<string, string>): Filtered {
  const byKey = new Map(resources.map((r) => [r.key, r]));
  const scoped = inScope(resources, edges, f);
  const inEnv = scoped.filter((r) => !r.hidden);
  const searching = !!f.q.trim();

  // Layers.
  const layerCounts = new Map<Layer, number>();
  for (const r of inEnv) {
    const c = categoryOf(r);
    if (isSupport(c)) layerCounts.set(c, (layerCounts.get(c) ?? 0) + 1);
  }
  const onLayer = (r: Resource) => {
    const c = categoryOf(r);
    return !isSupport(c) || f.layers.has(c) || !!f.kinds?.has(r.kind);
  };
  const pool = searching || f.idle || f.problems ? inEnv : inEnv.filter(onLayer);

  const kindCounts = new Map<ResourceKind, number>();
  for (const r of pool) kindCounts.set(r.kind, (kindCounts.get(r.kind) ?? 0) + 1);
  let idleCount = 0, problemCount = 0;
  for (const r of inEnv) {
    if (f.kinds && !f.kinds.has(r.kind)) continue;
    if (r.idle) idleCount++;
    if (isProblemResource(r)) problemCount++;
  }

  let shown = pool.filter((r) => passes(r, { ...f, q: "" }));
  let matches: Set<string> | null = null;
  const context = new Set<string>();
  let hiddenMatches = 0;
  if (searching) {
    const base = new Map(shown.map((r) => [r.key, r]));
    const hits = new Set(shown.filter((r) => matchesQuery(r, f.q, hay?.get(r.key))).map((r) => r.key));
    for (const r of scoped) if (r.hidden && passes(r, f, hay?.get(r.key))) hiddenMatches++;
    for (const e of edges)
      for (const [hit, other] of [[e.from, e.to], [e.to, e.from]]) {
        const n = hits.has(hit) && !hits.has(other) ? base.get(other) : undefined;
        if (n && onLayer(n)) context.add(other);
      }
    matches = hits;
    shown = shown.filter((r) => hits.has(r.key) || context.has(r.key));
  }
  const listed = shown;

  // Pass-through resources: drawn as a label on the connection they carry.
  const shownKeys = new Set(shown.map((r) => r.key));
  const passThrough = new Set<string>();
  const ins = new Map<string, Edge[]>(), outs = new Map<string, Edge[]>();
  for (const e of edges) {
    if (PASS_THROUGH.has(byKey.get(e.to)?.kind as ResourceKind)) (ins.get(e.to) ?? ins.set(e.to, []).get(e.to)!).push(e);
    if (PASS_THROUGH.has(byKey.get(e.from)?.kind as ResourceKind)) (outs.get(e.from) ?? outs.set(e.from, []).get(e.from)!).push(e);
  }
  const via: Edge[] = [];
  for (const x of inEnv) {
    if (!PASS_THROUGH.has(x.kind)) continue;
    const a = (ins.get(x.key) ?? []).filter((e) => e.from !== x.key);
    const b = (outs.get(x.key) ?? []).filter((e) => e.to !== x.key);
    const drawnIn = a.filter((e) => shownKeys.has(e.from) && !passThroughKind(byKey.get(e.from)));
    const drawnOut = b.filter((e) => shownKeys.has(e.to) && !passThroughKind(byKey.get(e.to)));
    if (!drawnIn.length || !drawnOut.length) continue;
    const needed = isProblemResource(x) || !!matches?.has(x.key) || (isSupport(categoryOf(x)) && onLayer(x));
    if (shownKeys.has(x.key) && needed) continue;
    passThrough.add(x.key);
    let n = 0;
    for (const ea of drawnIn)
      for (const eb of drawnOut) {
        if (ea.from === eb.to || n >= VIA_PAIRS_MAX) continue;
        n++;
        via.push({
          id: `${ea.from}->${eb.to}:via:${x.key}`,
          from: ea.from,
          to: eb.to,
          kind: eb.kind,
          label: `via ${x.name}`,
          evidence: [...new Set([...ea.evidence, ...eb.evidence])].slice(0, 4),
          confidence: weaker(ea.confidence, eb.confidence),
          ...(ea.routing ?? eb.routing ? { routing: ea.routing ?? eb.routing } : {}),
        });
      }
  }
  if (passThrough.size) shown = shown.filter((r) => !passThrough.has(r.key));

  const keys = new Set(shown.map((r) => r.key));
  const between = [...edges.filter((e) => keys.has(e.from) && keys.has(e.to)), ...via.filter((e) => keys.has(e.from) && keys.has(e.to))];
  const confidenceCounts = Object.fromEntries(CONFIDENCES.map((c) => [c, 0])) as Record<Confidence, number>;
  for (const e of between) confidenceCounts[e.confidence]++;
  const drawnEdges = f.edgeConfidence ? between.filter((e) => f.edgeConfidence!.has(e.confidence)) : between;
  return { resources: shown, listed, edges: drawnEdges, matches, context, kindCounts, layerCounts, confidenceCounts, idleCount, problemCount, hiddenMatches, passThrough };
}

const passThroughKind = (r: Resource | undefined) => !!r && PASS_THROUGH.has(r.kind);
const weaker = (a: Confidence, b: Confidence): Confidence => (confidenceRank(a) >= confidenceRank(b) ? a : b);

// The filters changed just enough to draw one resource (a link to it, a jump from another panel): its layer comes on,
// and only the filters that exclude it are cleared. A hidden row is never drawn, so nothing changes for it.
export function revealFilters(r: Resource, f: MapFilters, resources: readonly Resource[], edges: readonly Edge[]): MapFilters {
  if (r.hidden) return f;
  const c = categoryOf(r);
  const picked = !!f.kinds?.has(r.kind);
  const next: MapFilters = {
    ...f,
    layers: isSupport(c) && !picked && !f.layers.has(c) ? new Set([...f.layers, c]) : f.layers,
    kinds: picked ? f.kinds : null,
    idle: f.idle && !!r.idle,
    problems: f.problems && isProblemResource(r),
    q: matchesQuery(r, f.q) ? f.q : "",
  };
  const within = (env: string, region: string) => inScope(resources, edges, { env, region }).some((x) => x.key === r.key);
  if (!within("all", next.region)) next.region = "all";
  if (!within(next.env, next.region)) next.env = "all";
  return next;
}

// How many filters differ from the defaults (the phone's Filters button badge and the desktop Reset chip).
export const activeFilterCount = (f: MapFilters) =>
  Number(f.env !== "all") + Number(!!f.kinds) + Number(f.idle) + Number(f.problems) + Number(!!f.edgeConfidence) + Number(!sameSet(f.layers, DEFAULT_FILTERS.layers));

const sameSet = <T,>(a: ReadonlySet<T>, b: ReadonlySet<T>) => a.size === b.size && [...a].every((x) => b.has(x));

// ---- the URL (F44): filters survive a reload and can be shared ----
// q, env, kinds (comma list), problems=1, idle=1, region, layers (comma list; "none" = every support layer off),
// conn (comma list of confidences, "allowed" spelled as the page names it: "possible"). Defaults are left out, except
// ?region=all where the URL already says it: there it wins over the region the console remembers. Unknown values are
// ignored.
const CONN: Record<Confidence, string> = { config: "config", confirmed: "confirmed", allowed: "possible", mentioned: "mentioned" };
export function filtersToParams(f: MapFilters, p: URLSearchParams = new URLSearchParams()): URLSearchParams {
  const set = (k: string, v: string | null) => (v === null ? p.delete(k) : p.set(k, v));
  set("q", f.q.trim() ? f.q : null);
  set("env", f.env !== "all" ? f.env : null);
  set("kinds", f.kinds ? [...f.kinds].sort().join(",") || "none" : null);
  set("problems", f.problems ? "1" : null);
  set("idle", f.idle ? "1" : null);
  if (f.region !== "all" || p.get("region") !== "all") set("region", f.region !== "all" ? f.region : null);
  set("layers", sameSet(f.layers, DEFAULT_FILTERS.layers) ? null : SUPPORT_ORDER.filter((l) => f.layers.has(l)).join(",") || "none");
  set("conn", f.edgeConfidence && f.edgeConfidence.size < CONFIDENCES.length ? CONFIDENCES.filter((c) => f.edgeConfidence!.has(c)).map((c) => CONN[c]).join(",") || "none" : null);
  return p;
}

// `saved`: the layers this browser keeps on (layers.ts), used when the URL names none.
export function filtersFromParams(p: URLSearchParams, isKind: (k: string) => k is ResourceKind, saved: Iterable<Layer> = DEFAULT_LAYERS): MapFilters {
  const list = (k: string) => {
    const v = p.get(k);
    return v === null ? null : v === "none" ? [] : v.split(",").map((x) => x.trim()).filter(Boolean);
  };
  const named = list("kinds");
  const kinds = named ? new Set(named.filter(isKind)) : null;
  const layers = list("layers");
  const conn = list("conn");
  // "allowed" is how links spelled every rule-backed connection before the confirmed ones had a name of their own.
  const before = !!conn?.includes("allowed");
  const confs = conn ? CONFIDENCES.filter((c) => conn.includes(CONN[c]) || (before && (c === "confirmed" || c === "allowed"))) : null;
  return {
    env: p.get("env") || "all",
    q: p.get("q") ?? "",
    kinds,
    problems: p.get("problems") === "1",
    idle: p.get("idle") === "1",
    region: p.get("region") || "all",
    layers: layers ? new Set(SUPPORT_ORDER.filter((l) => layers.includes(l))) : new Set(saved),
    edgeConfidence: confs && confs.length < CONFIDENCES.length ? new Set(confs) : null,
  };
}
