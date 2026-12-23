// Audit log in the console's own DB. Every console action writes an "intent" row before the AWS call and a
// "result" row after; if the intent can't be written the action is refused (callers fail closed). Changes go through
// the mutation coordinator (./mutations.ts), which commits the intent together with its operation row.
// writeAudit() resolves only once the row is committed: on its own, or — called inside a db.tx() — together with that
// transaction (src/lib/db-core.ts never lets it join someone else's).
import "server-only";
import { insertAudit, type AuditRecord, type Db } from "../db-core.ts";
import { PAIR_MS, auditOperation, pairLoose } from "../audit-rules.ts";
import type { AuditEntry, AuditLogPage } from "../types.ts";
import { getDb, newId } from "./db.ts";
import { HttpError } from "./errors.ts";

// AuditEntry or the coordinator's AuditRecord (env/target optional). `db`: write through this handle (a transaction).
export async function writeAudit(e: AuditEntry | AuditRecord, db?: Db) {
  await insertAudit(db ?? (await getDb()), { ...e, params: e.params ?? {} }, newId());
}

interface Row {
  id: string;
  at: number;
  phase: string;
  env: string | null;
  target: string | null;
  action: string | null;
  actor: string | null;
  ip: string | null;
  reason: string | null;
  params: string | null;
  result: string | null;
  detail: string | null;
  operation_id: string | null;
  region: string | null;
}

const RESULTS = new Set(["ok", "error", "unknown"]);

export async function readAudit(limit: number, env?: string): Promise<AuditEntry[]> {
  const db = await getDb();
  const rows = env
    ? await db.all<Row>("SELECT * FROM audit WHERE env = ? ORDER BY at DESC LIMIT ?", [env, limit])
    : await db.all<Row>("SELECT * FROM audit ORDER BY at DESC LIMIT ?", [limit]);
  return rows.map(entryOf);
}

const entryOf = (r: Row): AuditEntry => ({
  at: Number(r.at),
  phase: r.phase === "intent" ? "intent" : "result",
  env: r.env ?? "",
  target: r.target ?? "",
  action: r.action ?? "",
  user: r.actor ?? "",
  ip: r.ip ?? undefined,
  reason: r.reason ?? undefined,
  params: safeJson(r.params),
  result: r.result && RESULTS.has(r.result) ? (r.result as AuditEntry["result"]) : undefined,
  detail: r.detail ?? undefined,
  operationId: r.operation_id ?? undefined,
  region: r.region ?? undefined,
});

// ---------- one line per action ----------

export interface AuditFilter {
  env?: string;
  region?: { id: string; envs: string[] }; // rows from before entries carried a region: by their environment
  q?: string; // every word must be somewhere in the action's rows
  from?: number; // inclusive
  to?: number; // inclusive
  cursor?: string;
  limit?: number;
}

// The row an action is listed under: its first. The other rows of the action never start a line of their own, so a page
// boundary can't split one. Without an operation id a result is somebody's when the same change was announced before it.
const FIRST = `((a.operation_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM audit i
    WHERE i.operation_id = a.operation_id AND (i.at, i.phase, i.id) < (a.at, a.phase, a.id)))
  OR (a.operation_id IS NULL AND (a.phase = 'intent' OR NOT EXISTS (SELECT 1 FROM audit i WHERE i.operation_id IS NULL AND i.phase = 'intent'
    AND i.at BETWEEN a.at - ${PAIR_MS} AND a.at AND i.action = a.action AND i.actor = a.actor
    AND COALESCE(i.target, '') = COALESCE(a.target, '')))))`;
const TEXT = ["id", "actor", "target", "action", "reason", "detail", "params", "operation_id"].map((c) => `COALESCE(${c}, '')`).join(" || ' ' || ");
// A word is looked for in every row once (hitN), and an action has it when any of its rows does: asking per action
// instead would scan the log again for each.
const hits = (n: number, since: boolean) =>
  `hit${n} AS MATERIALIZED (SELECT id, operation_id, at, action, actor, COALESCE(target, '') AS target FROM audit
  WHERE ${since ? "at >= ? AND " : ""}LOWER(${TEXT}) LIKE ? ESCAPE '!')`;
const has = (n: number) => `(a.id IN (SELECT id FROM hit${n}) OR a.operation_id IN (SELECT operation_id FROM hit${n} WHERE operation_id IS NOT NULL)
  OR (a.operation_id IS NULL AND a.phase = 'intent' AND EXISTS (SELECT 1 FROM hit${n} h
    WHERE h.operation_id IS NULL AND h.at BETWEEN a.at AND a.at + ${PAIR_MS} AND h.action = a.action AND h.actor = a.actor AND h.target = COALESCE(a.target, ''))))`;

const marks = (list: readonly unknown[]) => list.map(() => "?").join(", ");
const cursorOf = (r: Pick<Row, "at" | "id">) => `${r.at}~${r.id}`;
function parseCursor(v: string): [number, string] {
  const m = /^(\d{1,15})~([\w:-]{1,100})$/.exec(v);
  if (!m) throw new HttpError(400, "cursor is not one this log gave out");
  return [Number(m[1]), m[2]];
}

// Actions newest first, filtered and paged in SQL by (at, id), so a filter reaches the whole log and not just the rows
// already loaded. When the range runs out, `earlier` says whether something older matches. `verified` adds what became
// of each change afterwards (console.ts withVerification).
export async function auditPage(
  f: AuditFilter = {},
  verified: (rows: AuditEntry[]) => Promise<AuditEntry[]> = async (rows) => rows,
): Promise<AuditLogPage> {
  const db = await getDb();
  const limit = f.limit ?? 100;
  const where: string[] = [FIRST];
  const args: unknown[] = [];
  const and = (sql: string, ...values: unknown[]) => (where.push(sql), args.push(...values));
  if (f.env) and("a.env = ?", f.env);
  if (f.region) {
    const byEnv = f.region.envs.length ? ` OR (a.region IS NULL AND a.env IN (${marks(f.region.envs)}))` : "";
    and(`(a.region = ?${byEnv})`, f.region.id, ...f.region.envs);
  }
  const words = (f.q ?? "").toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6).map((w) => `%${w.replace(/[!%_]/g, "!$&")}%`);
  words.forEach((_, n) => and(has(n)));
  // The rows that have each word, from the range's start on: a result is never older than its intent.
  const search = (since?: number) => (words.length ? `WITH ${words.map((_, n) => hits(n, since !== undefined)).join(", ")} ` : "");
  const searchArgs = (since?: number) => words.flatMap((w) => (since === undefined ? [w] : [since, w]));
  if (f.to !== undefined) and("a.at <= ?", f.to);
  const [older, olderArgs] = [[...where], [...args]]; // the same question without the range's start
  if (f.from !== undefined) and("a.at >= ?", f.from);
  if (f.cursor) and("(a.at, a.id) < (?, ?)", ...parseCursor(f.cursor));
  const found = await db.all<Row>(
    `${search(f.from)}SELECT a.* FROM audit a WHERE ${where.join(" AND ")} ORDER BY a.at DESC, a.id DESC LIMIT ?`,
    [...searchArgs(f.from), ...args, limit + 1],
  );
  const page = found.slice(0, limit);

  // The other rows of these actions.
  const ids = page.flatMap((r) => (r.operation_id ? [r.operation_id] : []));
  const byOp = new Map<string, AuditEntry[]>();
  if (ids.length) {
    const all = await db.all<Row>(`SELECT * FROM audit WHERE operation_id IN (${marks(ids)})`, ids);
    for (const e of await verified(all.map(entryOf))) byOp.set(e.operationId!, [...(byOp.get(e.operationId!) ?? []), e]);
  }
  const loose = page.filter((r) => !r.operation_id && r.phase === "intent").map((r) => ({ id: r.id, e: entryOf(r) }));
  let pairs = new Map<AuditEntry, AuditEntry[]>();
  if (loose.length) {
    const actions = [...new Set(loose.map((x) => x.e.action))];
    const span = [Math.min(...loose.map((x) => x.e.at)), Math.max(...loose.map((x) => x.e.at)) + PAIR_MS];
    // Intents too: one that is on another page (or filtered out) keeps its own result.
    const found = await db.all<Row>(`SELECT * FROM audit WHERE operation_id IS NULL AND action IN (${marks(actions)}) AND at BETWEEN ? AND ?`, [...actions, ...span]);
    const near = found.map((r) => loose.find((x) => x.id === r.id)?.e ?? entryOf(r));
    pairs = pairLoose(near.filter((e) => e.phase === "intent"), near.filter((e) => e.phase === "result"));
  }
  const looseOf = new Map(loose.map((x) => [x.id, x.e]));
  const now = Date.now();
  const rows = page.map((r) => {
    const own = looseOf.get(r.id) ?? entryOf(r);
    return auditOperation(r.id, r.operation_id ? byOp.get(r.operation_id)! : [own, ...(pairs.get(own) ?? [])], now);
  });
  if (found.length > limit) return { rows, next: cursorOf(page[page.length - 1]) };
  if (f.from === undefined) return { rows };
  const before = await db.get<{ at: number }>(
    `${search()}SELECT a.at FROM audit a WHERE ${older.join(" AND ")} AND a.at < ? ORDER BY a.at DESC LIMIT 1`,
    [...searchArgs(), ...olderArgs, f.from],
  );
  return { rows, ...(before ? { earlier: Number(before.at) } : {}) };
}

const safeJson = (s: string | null) => {
  try {
    return s ? (JSON.parse(s) as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

// Remembered per service so "start" brings back the task count "stop" took away (ECS itself forgets it).
export async function rememberDesired(env: string, service: string, n: number) {
  const db = await getDb();
  await db.run("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", [`desired:${env}/${service}`, String(n)]);
}

export async function recallDesired(env: string, service: string): Promise<number | undefined> {
  const db = await getDb();
  const r = await db.get<{ value: string }>("SELECT value FROM settings WHERE key = ?", [`desired:${env}/${service}`]);
  const n = Number(r?.value);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}
