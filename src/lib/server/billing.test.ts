// The Cost Explorer side of Costs, in child processes (billing.ts is server-only): what the AWS source asks for and how it
// reads the answer, against a local endpoint standing in for Cost Explorer, and when a snapshot is paid for.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const mod = (f: string) => JSON.stringify(new URL(f, import.meta.url).href);

// Runs a script under the react-server condition and parses the last line it prints.
async function child(script: string, env: Record<string, string>) {
  const { stdout } = await promisify(execFile)(process.execPath, ["--conditions=react-server", "--no-warnings", "--input-type=module", "-e", script], {
    encoding: "utf8", timeout: 90_000, env: { ...process.env, NODE_TEST_CONTEXT: "", ...env },
  });
  return JSON.parse(stdout.trim().split("\n").pop()!);
}

test("the forecast asks for the remaining days one by one and adds them up, in one request", async () => {
  const asked: { target?: string; body: Record<string, unknown> }[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      asked.push({ target: String(req.headers["x-amz-target"]), body: JSON.parse(raw) });
      // Total is made to disagree: for a request inside a month AWS may answer with the whole month, spend so far included.
      res.setHeader("content-type", "application/x-amz-json-1.1");
      res.end(JSON.stringify({
        Total: { Amount: "497.94", Unit: "USD" },
        ForecastResultsByTime: [
          { TimePeriod: { Start: "2026-12-30", End: "2026-12-31" }, MeanValue: "70.50" },
          { TimePeriod: { Start: "2026-12-31", End: "2027-01-01" }, MeanValue: "77.08" },
        ],
      }));
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  try {
    const out = await child(
      `const { awsBilling } = await import(${mod("./billing-aws.ts")});
       const b = awsBilling();
       console.log(JSON.stringify({ amount: await b.forecast("2026-12-30", "2027-01-01"), requests: b.requests() }));`,
      {
        AWS_ENDPOINT_URL_COST_EXPLORER: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test", AWS_PROFILE: "", AWS_SESSION_TOKEN: "",
      },
    );
    assert.equal(asked.length, 1);
    assert.match(asked[0].target!, /GetCostForecast$/);
    assert.equal(asked[0].body.Granularity, "DAILY");
    assert.deepEqual(asked[0].body.TimePeriod, { Start: "2026-12-30", End: "2027-01-01" });
    assert.equal(out.amount.toFixed(2), "147.58");
    assert.equal(out.requests, 1);
  } finally {
    server.close();
  }
});

// A counting source in place of Cost Explorer, and a clock the scenario moves.
const paid = `
const { getDb } = await import(${mod("./db.ts")});
const { spendView } = await import(${mod("./billing.ts")});
const g = globalThis;
let now = Date.UTC(2026, 11, 22, 9), n = 0, fail = false;
Date.now = () => now;
g.__consoleBilling = Promise.resolve({
  kind: "mock", requests: () => n,
  async costAndUsage(q) { n++; await new Promise((r) => setTimeout(r, 20)); if (fail) throw new Error("no answer"); return [{ start: "2026-12-21", keys: q.groupBy.map(() => "S3"), amount: 1, estimated: true }]; },
  async forecast() { n++; return 10; },
  async anomalies() { n++; return []; },
});
const db = await getDb();
const HOUR = 3600_000, out = {};
const reads = async (k) => { await Promise.all(Array.from({ length: k }, () => spendView())); return n; };
const otherConsole = () => { delete g.__consoleCosts; }; // a second process: same database, nothing in memory
`;

const throwaway = async (script: string) => {
  const dir = mkdtempSync(path.join(tmpdir(), "dc-costs-"));
  try {
    return await child(paid + script, { CONSOLE_SOURCE: "mock", CONSOLE_DATA_DIR: dir, CONSOLE_SQLITE_PATH: path.join(dir, "console.db"), DATABASE_URL: "", CONSOLE_CONFIG: "", AUTH_MODE: "dev" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

test("polling pays for one snapshot per cache period, however many pages, widgets and consoles ask", async () => {
  const out = await throwaway(`
    out.first = await reads(8);
    now += 5 * 60_000; out.poll = await reads(3);
    otherConsole(); out.other = await reads(3);
    now += 6 * HOUR; out.nextPeriod = await reads(8);
    // Two consoles find the same expired snapshot: the one that did not claim it answers with the numbers it has.
    now += 7 * HOUR;
    const a = spendView();
    while (!JSON.parse((await db.get("SELECT value FROM settings WHERE key = 'costs:snapshot'")).value).claimedAt) await new Promise((r) => setTimeout(r, 1));
    const mine = [g.__consoleCosts, g.__consoleCostsInflight]; delete g.__consoleCosts; delete g.__consoleCostsInflight;
    out.waiting = (await spendView()).status; out.claimed = n;
    await a; out.both = n;
    console.log(JSON.stringify(out));`);
  assert.deepEqual(out, { first: 4, poll: 4, other: 4, nextPeriod: 8, waiting: "ok", claimed: out.claimed, both: 12 });
});

test("a console that finds another taking the first snapshot says so, and shows it as soon as it is there", async () => {
  const out = await throwaway(`
    const a = spendView();
    while (!(await db.get("SELECT value FROM settings WHERE key = 'costs:snapshot'"))) await new Promise((r) => setTimeout(r, 1));
    delete g.__consoleCosts; delete g.__consoleCostsInflight;
    const b = await spendView(); out.waiting = [b.status, b.code, b.fix];
    const mine = g.__consoleCosts; await a; g.__consoleCosts = mine; // the second console's own memory, once the first is done
    now += 15_000; out.then = (await spendView()).status; out.paid = n;
    console.log(JSON.stringify(out));`);
  assert.deepEqual(out, { waiting: ["unavailable", "pending", []], then: "ok", paid: 4 });
});

test("a snapshot kept by a version that read the forecast differently is not reused", async () => {
  const out = await throwaway(`
    await db.run("INSERT INTO settings (key, value) VALUES ('costs:snapshot', ?)", [JSON.stringify({ snapshot: { v: 1, fetchedAt: now, source: "mock", tagKey: "aws:ecs:clusterName" } })]);
    out.requests = await reads(1);
    out.monthEnd = (await spendView()).forecast.monthEnd;
    console.log(JSON.stringify(out));`);
  assert.deepEqual(out, { requests: 4, monthEnd: 11 });
});

test("a failing Cost Explorer is asked less and less often by open pages, never more than the cache period apart", async () => {
  const out = await throwaway(`
    fail = true;
    const at = []; const start = now;
    for (; now < start + 24 * HOUR; now += 5 * 60_000) { const before = n; await reads(2); if (n > before) at.push((now - start) / 60_000); }
    fail = false; now += 6 * HOUR; await reads(1); out.after = (await spendView()).status;
    console.log(JSON.stringify({ ...out, at }));`);
  assert.deepEqual(out.at, [0, 15, 45, 105, 225, 465, 825, 1185]);
  assert.equal(out.after, "ok");
});
