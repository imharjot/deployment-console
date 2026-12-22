// Request performance reads whole, finished buckets whichever source measures it: a load balancer's metrics (production)
// or the reverse proxy's access log (staging). Runs on the simulated account, in a child process ("server-only" resolves
// under the react-server condition).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const scenario = `
const { mock } = await import("node:test");
const { performance } = await import(${JSON.stringify(new URL("./observe.ts", import.meta.url).href)});
// 43 seconds into a minute that is itself inside a 5-minute bucket.
mock.timers.enable({ apis: ["Date"], now: Math.floor(Date.now() / 300_000) * 300_000 + 2 * 60_000 + 43_000 });
const out = { now: Date.now(), runs: [] };
const real = setInterval(() => mock.timers.tick(200), 20); // the simulated query takes 900 ms of this clock
for (const [env, minutes] of [["staging", 60], ["staging", 360], ["production", 60]]) {
  const p = await performance(env, minutes);
  out.runs.push({ env, source: p.source, stepMs: p.stepSec * 1000, times: p.rps.series.find((s) => s.id === "rps-total").points.map(([t]) => t) });
}
clearInterval(real);
process.stdout.write("\\n" + JSON.stringify(out));
process.exit(0);
`;

test("request rates end at the last finished bucket, from access logs as from the load balancer", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "observe-"));
  try {
    const env = { ...process.env, CONSOLE_SOURCE: "mock", CONSOLE_DATA_DIR: dir, CONSOLE_SQLITE_PATH: path.join(dir, "console.db"), DATABASE_URL: "", CONSOLE_CONFIG: "", AUTH_MODE: "dev" };
    const text = execFileSync(process.execPath, ["--conditions=react-server", "--no-warnings", "--input-type=module", "-e", scenario], { encoding: "utf8", env, timeout: 120_000 });
    const out = JSON.parse(text.trim().split("\n").pop()!) as { now: number; runs: { env: string; source: string; stepMs: number; times: number[] }[] };
    assert.deepEqual(out.runs.map((r) => [r.env, r.source, r.stepMs]), [["staging", "access-logs", 60_000], ["staging", "access-logs", 300_000], ["production", "alb", 60_000]]);
    for (const r of out.runs) {
      const what = `${r.env} ${r.stepMs}`;
      assert.ok(r.times.length > 50, what);
      assert.ok(r.times.every((t) => t % r.stepMs === 0), `${what}: on the clock`);
      assert.ok(r.times.at(-1)! + r.stepMs <= out.now, `${what}: the last bucket was over when it was read`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
