// Which log streams belong to which service (pure). Every container that logs to CloudWatch is one place to read: a log
// group and the stream prefix ECS gives the container. The same rule scopes every reader, so live, history, ranges and
// raw queries read the same lines, and a hidden service's lines are never among them.
import { commandsIn } from "./insights-text.ts";
import { ALWAYS, NEVER } from "./logplan.ts";
import { HttpError } from "./server/errors.ts";
import type { LogProblem, LogSource, LogWindow, RawContainer } from "./types.ts";

export function groupBy<K, V>(list: readonly V[], key: (v: V) => K): Map<K, V[]> {
  const out = new Map<K, V[]>();
  for (const v of list) {
    const k = key(v), had = out.get(k);
    if (had) had.push(v);
    else out.set(k, [v]);
  }
  return out;
}

// One container's place in CloudWatch Logs. `region` only when it isn't the service's own.
export interface ServiceLogs {
  container: string;
  group: string;
  prefix?: string; // streams are "<prefix><task id>"
  region?: string;
}

export interface UnreadLogs {
  container: string;
  why: string;
}

// The containers of a task definition whose output the console can read (the main one first), and the others with the reason.
export function serviceLogs(containers: readonly RawContainer[], main?: string): { logs?: ServiceLogs[]; unread?: UnreadLogs[] } {
  const ordered = [...containers].sort((a, b) => Number(b.name === main) - Number(a.name === main));
  const logs = ordered.filter((c) => c.logGroup).map((c): ServiceLogs => ({
    container: c.name, group: c.logGroup!,
    ...(c.logStreamPrefix ? { prefix: `${c.logStreamPrefix}/${c.name}/` } : {}), ...(c.logRegion ? { region: c.logRegion } : {}),
  }));
  const unread = ordered.filter((c) => !c.logGroup).map((c) => ({
    container: c.name,
    why: c.logDriver ? `its log driver is ${c.logDriver}, which can't be read here` : "it has no log driver that writes to CloudWatch (awslogs)",
  }));
  return { ...(logs.length ? { logs } : {}), ...(unread.length ? { unread } : {}) };
}

// Where one read goes. Several services can write to one place without a prefix to tell them apart: `service` names them all.
export interface Target {
  service: string;
  container?: string;
  region: string;
  group: string;
  prefix?: string;
  infrequent?: boolean; // an Infrequent Access group: only Logs Insights can read it
}

export interface LoggedService {
  id: string;
  hidden?: boolean;
  logs?: ServiceLogs[];
  unread?: UnreadLogs[];
}

export type Place = Pick<Target, "region" | "group" | "prefix">;
export const placeKey = (p: Place) => `${p.region}|${p.group}|${p.prefix ?? ""}`;

// The places of the hidden services of some environments, for the two checks below.
export const hiddenPlaces = (services: readonly LoggedService[], region: string): Place[] =>
  services.filter((s) => s.hidden).flatMap((s) => (s.logs ?? []).map((l) => ({ region: l.region ?? region, group: l.group, prefix: l.prefix })));

// Whether reading a place would also show a hidden service's lines: it has no prefix, or one the hidden streams share.
const shows = (p: Place, hidden: readonly Place[]) =>
  hidden.some((h) => h.region === p.region && h.group === p.group && (!p.prefix || !!h.prefix?.startsWith(p.prefix)));

// "a,b", "a/container" or "all" → what to read. Only a visible service of the environment can be asked for; "all" leaves
// out what can't be shown without a hidden service's lines and says so, and naming such a service is refused.
const MIXED = "a hidden service writes to the same log group and their lines can't be told apart";
export function scopeTargets(
  services: readonly LoggedService[], v: string, region: string, hidden: readonly Place[],
): { targets: Target[]; problems: LogProblem[] } {
  const visible = services.filter((s) => !s.hidden);
  const wanted = v === "all" ? visible.filter((s) => s.logs).map((s) => s.id) : [...new Set(v.split(",").map((x) => x.trim()).filter(Boolean))];
  const targets = new Map<string, Target>();
  const problems: LogProblem[] = [];
  const bad: string[] = [], mixed: string[] = [];
  for (const id of wanted) {
    const slash = id.indexOf("/");
    const only = slash < 0 ? undefined : id.slice(slash + 1);
    const s = visible.find((x) => x.id === (slash < 0 ? id : id.slice(0, slash)));
    const logs = s?.logs?.filter((l) => !only || l.container === only) ?? [];
    const unread = s?.unread?.filter((u) => !only || u.container === only) ?? [];
    for (const u of unread) problems.push({ service: s!.id, container: u.container, message: `${u.container}: ${u.why}` });
    if (!logs.length) bad.push(unread.length ? `${id} (${unread[0].why})` : id);
    for (const l of logs) {
      const place = { region: l.region ?? region, group: l.group, prefix: l.prefix };
      if (shows(place, hidden)) {
        mixed.push(id);
        problems.push({ service: s!.id, container: l.container, message: MIXED });
        continue;
      }
      if (targets.has(placeKey(place))) continue;
      const here = (y: ServiceLogs) => placeKey({ ...y, region: y.region ?? region }) === placeKey(place);
      const writers = visible.flatMap((x) => (x.logs ?? []).filter(here).map((y) => ({ id: x.id, container: y.container })));
      const same = writers.every((w) => w.container === l.container);
      const service = [...new Set(writers.map((w) => w.id))].join(", ");
      targets.set(placeKey(place), { service, ...(same ? { container: l.container } : {}), ...place });
    }
  }
  if (bad.length || !wanted.length) throw new HttpError(400, `unknown service(s) or no logs: ${bad.join(", ") || "none"}`);
  if (mixed.length && (v !== "all" || !targets.size)) {
    const names = [...new Set(mixed)].join(", ");
    throw new HttpError(400, `${names} can't be shown: ${MIXED}`);
  }
  return { targets: [...targets.values()], problems };
}

// A log group opened on its own, by its key in the inventory. Refused when a hidden service writes to it.
export function groupTarget(g: { name: string; region: string; infrequent?: boolean }, hidden: readonly Place[]): Target {
  const t: Target = { service: g.name, region: g.region, group: g.name, ...(g.infrequent ? { infrequent: true } : {}) };
  if (shows(t, hidden)) throw new HttpError(403, "this log group holds the lines of a service that is hidden in this console");
  return t;
}

export function sourceOf(t: Target, stream: string): LogSource {
  const task = t.prefix && stream.startsWith(t.prefix) ? stream.slice(t.prefix.length) : undefined;
  return { service: t.service, ...(t.container ? { container: t.container } : {}), ...(task ? { task } : {}), group: t.group, stream };
}

// The place a line of a multi-group query came from: its group, and the longest prefix that fits its stream.
export const targetOf = (targets: readonly Target[], group: string, stream: string): Target | undefined =>
  targets
    .filter((t) => t.group === group && (!t.prefix || stream.startsWith(t.prefix)))
    .sort((a, b) => (b.prefix?.length ?? 0) - (a.prefix?.length ?? 0))[0];

// ---------- the same scope for Logs Insights ----------

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
const oneOf = (list: string[]) => (list.length === 1 ? esc(list[0]) : `(${list.map(esc).join("|")})`);

// Per group, its streams: a prefix says nothing about another group's streams. @log is "<account>:<group>".
function places(targets: readonly Target[]): string {
  const groups = groupBy(targets, (t) => t.group);
  return [...groups]
    .map(([group, list]) => {
      const log = `@log like /:${esc(group)}$/`;
      return list.some((t) => !t.prefix) ? log : `(${log} and @logStream like /^${oneOf(list.map((t) => t.prefix!))}/)`;
    })
    .join(" or ");
}
// The filter that keeps a query over these places' log groups to their streams; undefined when it reads whole groups.
export const insightsScope = (targets: readonly Target[]): string | undefined => (targets.some((t) => t.prefix) ? places(targets) : undefined);
// A service: term of the filter language, for planQuery().
export const serviceClause = (targets: readonly Target[]) => (match: (service: string) => boolean): string => {
  const mine = targets.filter((t) => match(t.service));
  return !mine.length ? NEVER : mine.length === targets.length ? ALWAYS : `(${places(mine)})`;
};

// Insights reads whole seconds, the last one to its end: this keeps a query to the millisecond.
export const windowFilter = (w: LogWindow) => `filter toMillis(@timestamp) >= ${w.from} and toMillis(@timestamp) <= ${w.to}`;

// SOURCE names log groups of its own, as a command, in a subquery or behind a join. A field may be called source, so what
// follows decides: a name in quotes or logGroups(…) anywhere, also in a text, for this must not depend on where CloudWatch
// takes a quote to end; and behind a bracket whatever can't follow a field. A comment can stand between any two words.
const GAP = String.raw`(?:\s|#[^\n]*\n)*`;
const AFTER_FIELD = String.raw`$|[\s#=!<>,)|+*%^.~-]|(?:like|in|not|and|or|as)\b`;
const NAMES_GROUPS = new RegExp(String.raw`\bsource${GAP}(?:loggroups\b|["'\x60])|\(${GAP}source\b${GAP}(?!${AFTER_FIELD})`, "i");

// A query a person typed, kept to these places and this window.
export function scopedQuery(targets: readonly Target[], query: string, w: LogWindow): string {
  const text = query.replace(/\r\n?|[\u2028\u2029]/g, "\n"); // one kind of line end: where a comment stops is no matter of opinion
  if (NAMES_GROUPS.test(text) || commandsIn(text).some((c) => c.word === "source" || c.word === "join")) {
    throw new HttpError(400, "SOURCE and join aren't available here: the query runs on the services chosen above it");
  }
  const scope = insightsScope(targets);
  return [...(scope ? [`filter ${scope}`] : []), windowFilter(w), text].join("\n| ");
}
