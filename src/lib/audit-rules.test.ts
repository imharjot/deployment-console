// The audit log read back as one line per action: pure rules, then the SQL behind it, on a database of its own (and on
// Postgres with PG_TEST_URL).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { RESULT_GRACE_MS, actionTitle, auditOperation, pairLoose, paramLines } from "./audit-rules.ts";
import type { AuditEntry } from "./types.ts";

const T = Date.parse("2026-10-05T10:00:00Z");
const row = (at: number, phase: AuditEntry["phase"], o: Partial<AuditEntry> = {}): AuditEntry => ({ at, phase, user: "alice@acme.example", env: "staging", target: "api", action: "services.scale", params: {}, ...o });

test("intent and result are one action; one without a result is running, then a warning", () => {
  const intent = row(T, "intent", { operationId: "op1", reason: "sale", params: { plan: { from: 1, to: 3 } } });
  const op = auditOperation("x", [row(T + 900, "result", { operationId: "op1", result: "ok", detail: "req-1" }), intent], T);
  assert.deepEqual([op.id, op.at, op.endedAt, op.outcome, op.reason, op.detail, op.entries.map((e) => e.phase)], ["op1", T, T + 900, "ok", "sale", "req-1", ["intent", "result"]]);
  assert.deepEqual(op.params, { plan: { from: 1, to: 3 } }, "what was planned, from the intent");
  assert.equal(auditOperation("x", [intent], T + RESULT_GRACE_MS - 1).outcome, "running");
  assert.equal(auditOperation("x", [intent], T + RESULT_GRACE_MS).outcome, "unrecorded");
  assert.equal(auditOperation("x", [row(T, "intent", { action: "approval.approve" })], T + 1e9).outcome, "ok", "a decision is complete once written");
  // The host never joined: the later check of the same change has the last word.
  const host = auditOperation("x", [intent, row(T + 900, "result", { result: "ok" }), row(T + 9e5, "result", { result: "error", detail: "never joined" })], T);
  assert.deepEqual([host.outcome, host.detail], ["error", "never joined"]);
});

test("rows without an operation id: each result goes to the nearest intent before it, of the same change", () => {
  const i1 = row(T, "intent"), i2 = row(T + 60_000, "intent"), other = row(T, "intent", { target: "worker" });
  const r1 = row(T + 500, "result"), r2 = row(T + 60_500, "result"), late = row(T + 9e6, "result");
  assert.deepEqual([...pairLoose([i1, i2, other], [r1, r2, late])], [[i1, [r1]], [i2, [r2]]]);
});

test("what changed reads as short lines", () => {
  assert.deepEqual(paramLines({ plan: { added: ["AUDIT_FLAG"], removed: [], revision: { from: 12, to: 13 } }, note: null, count: 3 }), [["plan", "added: AUDIT_FLAG · revision: from: 12 · to: 13"], ["count", "3"]]);
});

test("the timeline names an action by what the button says, and how it ended", () => {
  const td = (n: number) => `arn:aws:ecs:us-east-1:123456789012:task-definition/api-staging:${n}`;
  const title = (action: string, outcome: Parameters<typeof actionTitle>[0]["outcome"] = "ok", params = {}) => actionTitle({ action, outcome, params });
  assert.equal(title("services.switch", "ok", { from: td(123), to: td(122) }), "Switched to revision 122");
  assert.equal(title("services.switch", "error", { to: td(122) }), "Switch to revision 122 failed");
  assert.equal(title("services.switch", "error"), "Switch to another revision failed");
  assert.equal(title("env.update"), "Changed variables");
  assert.equal(title("env.reveal"), "Revealed variable values");
  assert.equal(title("services.restart", "running"), "Restart in progress");
  assert.equal(title("services.restart", "unknown"), "Restart · outcome unknown");
  assert.equal(title("provision.scale", "ok", { desiredBefore: 2, desiredAfter: 1 }), "Scaled from 2 to 1");
  assert.equal(title("s3.empty-bucket"), "s3.empty-bucket done", "an operation of the cloud map keeps its name");
});

const at = (m: string) => JSON.stringify(new URL(`./server/${m}`, import.meta.url).href);
const scenario = `
const { getDb } = await import(${at("db.ts")});
const { auditPage, writeAudit } = await import(${at("audit.ts")});
const T = ${T};
const put = (at, phase, o) => writeAudit({ at, phase, user: "alice@acme.example", env: "staging", target: "api", action: "services.scale", params: {}, ...o });
// 25 changes that share two milliseconds, intent and result each; the result carries the only mention of its request id.
for (let i = 0; i < 25; i++) {
  const o = { operationId: "op" + String(i).padStart(2, "0"), target: i % 5 ? "api" : "worker", env: i % 2 ? "staging" : "production" };
  await put(T + (i % 2), "intent", { ...o, params: { plan: { added: ["FLAG_" + i] } } });
  await put(T + (i % 2), "result", { ...o, result: "ok", detail: "req-" + i + "%" });
}
await put(T - 40 * 864e5, "intent", { operationId: "old", target: "api" });
await put(T - 1000, "intent", { action: "note.create", target: "n1", env: "" });
await put(T - 900, "result", { action: "note.create", target: "n1", env: "", result: "error", detail: "database is locked" });
await put(T - 800, "result", { action: "auth.login", target: "", env: "", result: "ok" });
await put(T - 700, "result", { operationId: "crashed", action: "services.stop", result: "unknown", region: "eu-west-1" });
const out = {};
const pages = [];
let cursor;
do { const p = await auditPage({ limit: 7, cursor }); pages.push(p.rows); cursor = p.next; } while (cursor && pages.length < 20);
const all = pages.flat();
out.sizes = pages.map((p) => p.length);
out.ids = all.length + "/" + new Set(all.map((r) => r.id)).size;
out.ordered = all.every((r, i) => !i || all[i - 1].at >= r.at);
out.split = all.filter((r) => r.id.startsWith("op") && r.entries.length !== 2).length;
out.rest = all.slice(25).map((r) => [r.action, r.outcome, r.entries.length]);
const ask = async (f) => { const p = await auditPage(f); return [p.rows.length, p.next ? "more" : null, p.earlier ? p.earlier - T : null]; };
out.detail = (await auditPage({ q: "REQ-13%" })).rows.map((r) => [r.id, r.entries.length]);
out.percent = (await auditPage({ q: "req-_%" })).rows.length;
out.words = (await auditPage({ q: "flag_10 scale" })).rows.map((r) => r.id);
out.loose = (await auditPage({ q: "locked" })).rows.map((r) => [r.action, r.entries.length]);
out.env = await ask({ env: "production" });
out.region = await ask({ region: { id: "eu-west-1", envs: [] } });
out.regionEnvs = await ask({ region: { id: "us-east-1", envs: ["production"] } });
out.range = await ask({ from: T - 864e5, to: T + 10 });
out.empty = await ask({ from: T - 20 * 864e5, to: T - 10 * 864e5, q: "scale" });
out.bad = await auditPage({ cursor: "x' OR 1=1" }).catch((e) => e.status);
await (await getDb()).close?.();
console.log(JSON.stringify(out));
process.exit(0);
`;

async function check(databaseUrl?: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, CONSOLE_SOURCE: "mock", CONSOLE_SQLITE_PATH: ":memory:", DATABASE_URL: databaseUrl ?? "" };
  const o = JSON.parse(execFileSync(process.execPath, ["--conditions=react-server", "--no-warnings", "--input-type=module", "-e", scenario], { encoding: "utf8", env, timeout: 60_000 }).trim().split("\n").pop()!);
  assert.deepEqual(o.sizes, [7, 7, 7, 7, 1], "25 + 4 actions, never a page boundary inside one");
  assert.equal(o.ids, "29/29");
  assert.equal(o.ordered, true);
  assert.equal(o.split, 0);
  assert.deepEqual(o.rest, [["services.stop", "unknown", 1], ["auth.login", "ok", 1], ["note.create", "error", 2], ["services.scale", "unrecorded", 1]]);
  assert.deepEqual(o.detail, [["op13", 2]], "a word only its result has");
  assert.equal(o.percent, 0, "% and _ are letters like any other");
  assert.deepEqual(o.words, ["op10"]);
  assert.deepEqual(o.loose, [["note.create", 2]]);
  assert.deepEqual(o.env, [13, null, null]);
  assert.deepEqual(o.region, [1, null, null]);
  assert.deepEqual(o.regionEnvs, [13, null, null]);
  assert.deepEqual(o.range, [28, null, -40 * 864e5], "says when the next older one was");
  assert.deepEqual(o.empty, [0, null, -40 * 864e5]);
  assert.equal(o.bad, 400);
}

test("SQL: filters reach the whole log, pages follow (at, id), an action is never split", () => check());

if (process.env.PG_TEST_URL) {
  test("the same on Postgres", async () => {
    const pg = (await import("pg")).default;
    const admin = new pg.Client({ connectionString: process.env.PG_TEST_URL });
    await admin.connect();
    const name = `audit_${process.pid}_${Date.now()}`;
    await admin.query(`CREATE DATABASE ${name}`);
    try {
      const url = new URL(process.env.PG_TEST_URL!);
      url.pathname = `/${name}`;
      await check(url.href);
    } finally {
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.end();
    }
  });
}
