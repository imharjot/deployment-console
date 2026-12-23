// The All-resources table's rules (pure; tested in table-rules.test.ts): filtering, sorting, CSV, the URL and the links
// between the table and the map. What both pages can filter by (environment, region, kinds, idle, problems, search) is
// decided by the map's own rules in filter.ts, so one filter lists the same resources on both.
import {
  CATEGORY_ORDER, KIND_INFO, categoryOf, kindLabelOf, serviceOf, type Edge, type Health, type Resource, type ResourceKind,
} from "../../lib/inventory/types.ts";
import { DEFAULT_FILTERS, REMOTE_TEXT, filtersToParams, inScope, isRemote, passes, type MapFilters } from "./filter.ts";

const RANK: Record<Health, number> = { error: 0, warning: 1, unknown: 2, stopped: 3, ok: 4 };

export type SortKey = "name" | "kind" | "service" | "category" | "env" | "region" | "health" | "source";
export interface TableFilters {
  q: string;
  kind: string; // "" = any; a kind, or for generic rows a Resource Explorer type; several from the map ("lambda,sqs", "none")
  service: string;
  category: string;
  region: string; // "" | "all" | region
  env: string; // "" | env id | "__shared"
  health: string; // "" | Health | "problems"
  source: string; // "" | provider | resource-explorer | tagging | config | cloudcontrol | reference
  hidden: boolean; // include hidden rows (a search always does)
  idle: boolean; // only idle resources
  sort: SortKey;
  dir: 1 | -1;
}
export const DEFAULT_TABLE: TableFilters = { q: "", kind: "", service: "", category: "", region: "", env: "", health: "", source: "", hidden: false, idle: false, sort: "health", dir: 1 };

export const sourceOf = (r: Pick<Resource, "source">) => r.source ?? "provider";
export const kindKeyOf = (r: Pick<Resource, "kind" | "resourceType">) => (r.kind === "aws-resource" && r.resourceType ? r.resourceType : r.kind);

export const kindsOf = (kind: string): ReadonlySet<string> | null => (!kind ? null : new Set(kind === "none" ? [] : kind.split(",")));

// The Kind menu's options for the filter as it is: several kinds picked on the map, or a kind no row has of its own
// (the map's one kind for every generic type), get an option too, so the menu always names what is filtered by.
export function kindOptions(options: [string, string][], kind: string): [string, string][] {
  if (!kind || options.some(([k]) => k === kind)) return options;
  const label = kind.includes(",") || kind === "none" ? `${kindsOf(kind)!.size} kinds` : Object.hasOwn(KIND_INFO, kind) ? KIND_INFO[kind as ResourceKind].label : kind;
  return [[kind, label], ...options];
}

// The rows a filter lists, sorted. A search covers hidden rows too: "nothing matches" must mean it isn't there.
export function tableRows(resources: readonly Resource[], edges: readonly Edge[], f: TableFilters, hay?: Map<string, string>): Resource[] {
  const shared = { kinds: kindsOf(f.kind), idle: f.idle, problems: f.health === "problems", q: f.q };
  const hidden = f.hidden || !!f.q.trim();
  const out = inScope(resources, edges, { env: f.env || "all", region: f.region || "all" }).filter(
    (r) =>
      (hidden || !r.hidden) &&
      passes(r, shared, hay?.get(r.key)) &&
      (!f.service || serviceOf(r) === f.service) &&
      (!f.category || categoryOf(r) === f.category) &&
      (!f.health || f.health === "problems" || r.health === f.health) &&
      (!f.source || sourceOf(r) === f.source),
  );
  const val = (r: Resource): string | number => {
    switch (f.sort) {
      case "kind":
        return kindLabelOf(r).toLowerCase();
      case "service":
        return serviceOf(r).toLowerCase();
      case "category":
        return CATEGORY_ORDER.indexOf(categoryOf(r));
      case "env":
        return r.env ?? "￿";
      case "region":
        return r.region;
      case "health":
        return RANK[r.health];
      case "source":
        return sourceOf(r);
      default:
        return r.name.toLowerCase();
    }
  };
  return out.sort((a, b) => {
    const x = val(a), y = val(b);
    const c = x < y ? -1 : x > y ? 1 : 0;
    return c * f.dir || a.name.localeCompare(b.name) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  });
}

// RFC 4180: quote every field, double the quotes. A leading = + - @ is prefixed with ' so a spreadsheet never runs it.
export function toCsv(rows: readonly Resource[]): string {
  const cell = (v: unknown) => {
    let s = v === undefined || v === null ? "" : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return `"${s.replace(/"/g, '""')}"`;
  };
  const head = ["name", "key", "kind", "service", "category", "environment", "region", "health", "reason", "source", "hidden", "idle", "account"];
  const lines = rows.map((r) =>
    [r.name, r.key, kindLabelOf(r), serviceOf(r), categoryOf(r), r.env ?? "", r.region, r.health, isRemote(r) ? REMOTE_TEXT : (r.healthReason ?? ""), sourceOf(r), r.hidden ? "yes" : "", r.idle?.why ?? "", r.account ?? ""].map(cell).join(","),
  );
  return [head.map(cell).join(","), ...lines].join("\r\n");
}

// ---- URL ----
const KEYS: (keyof TableFilters)[] = ["q", "kind", "service", "category", "region", "env", "health", "source"];
export function tableToParams(f: TableFilters, p = new URLSearchParams()): URLSearchParams {
  for (const k of KEYS) {
    const v = f[k] as string;
    if (k === "region" && (!v || v === "all") && p.get(k) === "all") continue; // said in a link: wins over the region the console remembers
    if (v && !(k === "region" && v === "all")) p.set(k, v);
    else p.delete(k);
  }
  for (const k of ["hidden", "idle"] as const) {
    if (f[k]) p.set(k, "1");
    else p.delete(k);
  }
  if (f.sort !== DEFAULT_TABLE.sort || f.dir !== DEFAULT_TABLE.dir) p.set("sort", `${f.dir < 0 ? "-" : ""}${f.sort}`);
  else p.delete("sort");
  return p;
}
const SORTS: SortKey[] = ["name", "kind", "service", "category", "env", "region", "health", "source"];
export function tableFromParams(p: URLSearchParams): TableFilters {
  const f: TableFilters = { ...DEFAULT_TABLE };
  for (const k of KEYS) (f as unknown as Record<string, string>)[k] = p.get(k) ?? "";
  f.hidden = p.get("hidden") === "1";
  f.idle = p.get("idle") === "1";
  const s = p.get("sort") ?? "";
  const key = s.replace(/^-/, "") as SortKey;
  if (SORTS.includes(key)) {
    f.sort = key;
    f.dir = s.startsWith("-") ? -1 : 1;
  }
  // The map's own spelling (/map?view=table&kinds=…&problems=1) works here too.
  if (!f.kind) f.kind = p.get("kinds") ?? "";
  if (!f.health && p.get("problems") === "1") f.health = "problems";
  return f;
}

// The query that shows on All resources what the map's filters show, with the same resource open.
export function tableSearch(f: MapFilters, open?: string | null): URLSearchParams {
  const kind = f.kinds ? [...f.kinds].sort().join(",") || "none" : "";
  const p = tableToParams({
    ...DEFAULT_TABLE, q: f.q.trim() ? f.q : "", env: f.env === "all" ? "" : f.env, region: f.region, kind, health: f.problems ? "problems" : "", idle: f.idle,
  });
  if (open) p.set("r", open);
  return p;
}

// …and back. The map has no service, category, source or single-health filter, and draws every generic type as one
// kind, so those narrow only the table.
export function mapSearch(f: TableFilters, open?: string | null): URLSearchParams {
  const kinds = kindsOf(f.kind);
  const p = filtersToParams({
    ...DEFAULT_FILTERS, q: f.q, env: f.env || "all", region: f.region || "all", idle: f.idle, problems: f.health === "problems",
    kinds: kinds && new Set([...kinds].map((k) => (Object.hasOwn(KIND_INFO, k) ? (k as ResourceKind) : "aws-resource"))),
  });
  p.delete("layers"); // the reader's own
  if (f.region === "all") p.set("region", "all"); // said in a link: carried on
  if (open) p.set("r", open);
  return p;
}
