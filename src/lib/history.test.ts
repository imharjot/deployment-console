import { test } from "node:test";
import assert from "node:assert/strict";
import { UPTIME_BASIS, WINDOW_MS, extendSpans, historyOf, rebuild, record, reset, restore, sampleCapMs, sinceIn, uptime, type Transition } from "./history.ts";

const NOW = 1_800_000_000_000;
const MIN = 60_000;
delete process.env.CONSOLE_SYNC_MINUTES;
const CAP = sampleCapMs(); // 5.5 min with the default pace

test("no samples → pct null, empty bars", () => {
  reset();
  const u = uptime("svc", NOW);
  assert.equal(u.pct, null);
  assert.ok(u.bars.every((b) => b === null));
  assert.equal(u.basis, UPTIME_BASIS);
});

// REVIEW R21: one UP sample three hours ago gave 100 %, no bars and 3 h covered for a 2 h window.
test("an expired sample no longer vouches for the window (computed at read time)", () => {
  reset();
  record("review/demo", "UP", NOW - 3 * 3600_000);
  const u = uptime("review/demo", NOW);
  assert.equal(u.pct, null);
  assert.equal(u.bars.filter(Boolean).length, 0);
  assert.equal(u.coveredMs, 0);
  assert.ok(u.coveredMs <= u.windowMs);
});

// F66: 110 min sampled only by the sampler (UP every 30 s), then 10 min DOWN polled every 10 s by a watching page.
test("uptime is weighted by time, not by how often somebody looked (≈91.7 %)", () => {
  reset();
  const start = NOW - 120 * MIN;
  for (let t = start; t < start + 110 * MIN; t += 30_000) record("svc", "UP", t);
  for (let t = start + 110 * MIN; t < NOW; t += 10_000) record("svc", "DOWN", t);
  const u = uptime("svc", NOW);
  assert.equal(u.pct, 91.7, "sample counting gave 78.6 %");
  assert.equal(u.coveredMs, 120 * MIN);
  assert.equal(u.gapMs, 0);
  assert.equal(u.since, start + 110 * MIN);
  assert.equal(u.bars.at(-1), "DOWN");
  assert.equal(u.bars[0], "UP");
});

test("parked states count as good, DOWN as bad; a sample speaks until the next sync is due; unobserved time is a gap", () => {
  reset();
  for (let i = 0; i < 10; i++) record("svc", "UP", NOW - 30 * MIN + i * 30_000); // 5 min UP
  record("svc", "DOWN", NOW - 25 * MIN);
  record("svc", "DOWN", NOW - 24.5 * MIN); // 1 min DOWN
  record("svc", "STOPPED", NOW - 24 * MIN); // then nothing
  const u = uptime("svc", NOW);
  assert.equal(u.coveredMs, 6 * MIN + CAP);
  assert.equal(u.pct, Math.round(((5 * MIN + CAP) / (6 * MIN + CAP)) * 1000) / 10);
  assert.equal(u.gapMs, 24 * MIN - CAP, "nobody has looked since");
  assert.equal(u.since, NOW - 24 * MIN);
  assert.ok(u.bars.includes("DOWN"), "worst state wins its bucket");
  assert.equal(u.bars.at(-1), null, "the unobserved last minutes are empty bars");
});

test("dedupes repeats within 5s, ignores out-of-order samples and trims beyond the window", () => {
  reset();
  record("svc", "UP", NOW - WINDOW_MS - 10 * MIN);
  record("svc", "UP", NOW - 1000);
  record("svc", "UP", NOW);
  record("svc", "DOWN", NOW - 2000); // late (older than the last kept sample): the newer sample stands
  const u = uptime("svc", NOW);
  assert.equal(u.bars.at(-1), "UP");
  assert.equal(u.pct, 100);
  assert.ok(u.coveredMs <= WINDOW_MS);
});

test("since survives beyond the window", () => {
  reset();
  record("svc", "DEPLOYING", NOW - 3 * 3600_000 - MIN);
  record("svc", "UP", NOW - 3 * 3600_000);
  for (let t = NOW - 10 * MIN; t <= NOW; t += 30_000) record("svc", "UP", t);
  assert.equal(uptime("svc", NOW).since, NOW - 3 * 3600_000);
});

// After a restart: transitions persisted in state_changes plus the spans the sampler observed.
test("restore rebuilds uptime from transitions inside observed spans; the downtime of the console is a gap", () => {
  reset();
  const transitions: Transition[] = [
    { at: NOW - 5 * 3600_000, state: "UP" }, // before the window: the state the window starts in
    { at: NOW - 60 * MIN, state: "DOWN", exact: true },
    { at: NOW - 50 * MIN, state: "UP", exact: true },
  ];
  // Observed 120..40 min ago, console down 40..20 min ago, observing again since 20 min ago.
  const spans: [number, number][] = [[NOW - 120 * MIN, NOW - 40 * MIN], [NOW - 20 * MIN, NOW]];
  const samples = rebuild(transitions, spans, NOW);
  assert.deepEqual(samples.map(([t, s, u]) => [(NOW - t) / MIN, s, (NOW - u!) / MIN]), [
    [120, "UP", 60], [60, "DOWN", 50], [50, "UP", 40], [20, "UP", 0],
  ]);
  record("svc", "UP", NOW - 30_000); // this process's own first sample
  restore("svc", samples, sinceIn(transitions));
  const u = uptime("svc", NOW);
  assert.equal(u.coveredMs, 100 * MIN, "80 min before the restart + 20 min after (own sample included)");
  assert.equal(u.pct, 90);
  assert.equal(u.gapMs, 20 * MIN);
  assert.equal(u.since, NOW - 50 * MIN);
  assert.equal(u.bars[30], "DOWN"); // 2-min buckets: 60 min ago is bucket 30
  assert.equal(u.bars[45], null, "the console was down then (40..20 min ago)");
});

test("restore never overwrites what this process recorded, nor a newer state's since", () => {
  reset();
  record("svc", "DOWN", NOW - 60_000);
  restore("svc", [[NOW - 10 * MIN, "UP", NOW - 30_000]], ["UP", NOW - 3600_000, true]);
  const u = uptime("svc", NOW);
  assert.equal(u.seenSince, NOW - 60_000, "the restored since belongs to another state");
  assert.equal(u.coveredMs, 9 * MIN + 60_000, "the restored span is cut at the first own sample");
});

test("extendSpans: extends within the gap, starts a new span after it, forgets old ones", () => {
  let s = extendSpans([], NOW - 120_000, 90_000);
  s = extendSpans(s, NOW - 90_000, 90_000);
  assert.deepEqual(s, [[NOW - 120_000, NOW - 90_000]]);
  s = extendSpans(s, NOW, 90_000); // 90 s later: still one span
  assert.deepEqual(s, [[NOW - 120_000, NOW]]);
  s = extendSpans(s, NOW + 5 * MIN, 90_000);
  assert.deepEqual(s, [[NOW - 120_000, NOW], [NOW + 5 * MIN, NOW + 5 * MIN]]);
  const later = NOW + WINDOW_MS + 4 * MIN;
  assert.equal(extendSpans(s, later, 90_000).length, 3, "kept for the longer look back");
  assert.deepEqual(extendSpans(s, later, 90_000, WINDOW_MS), [[NOW + 5 * MIN, NOW + 5 * MIN], [later, later]], "spans that ended before the window are dropped");
});

test("the first look is not a change: 'at least since', never 'since' — also after a restart", () => {
  reset();
  assert.deepEqual(record("svc", "UP", NOW - 11 * MIN), { exact: false });
  record("svc", "UP", NOW - 6 * MIN);
  let u = uptime("svc", NOW);
  assert.deepEqual([u.since, u.seenSince], [undefined, NOW - 11 * MIN]);
  assert.deepEqual(record("svc", "DOWN", NOW - 2 * MIN), { exact: true });
  u = uptime("svc", NOW);
  assert.deepEqual([u.since, u.seenSince], [NOW - 2 * MIN, undefined]);
  assert.deepEqual(sinceIn([{ at: 1, state: "UP", exact: true }]), ["UP", 1, false], "the oldest row kept is a first look, whatever it says");
  assert.deepEqual(sinceIn([{ at: 1, state: "UP" }, { at: 5, state: "DOWN", exact: true }]), ["DOWN", 5, true]);
  assert.deepEqual(sinceIn([{ at: 1, state: "UP" }, { at: 5, state: "DOWN" }]), ["DOWN", 5, false], "it changed while nobody watched");
});

test("a change that happened while nobody watched has no known start", () => {
  reset();
  record("svc", "UP", NOW - 100 * MIN);
  record("svc", "UP", NOW - 99 * MIN);
  assert.deepEqual(record("svc", "DOWN", NOW - 10 * MIN), { exact: false }, "monitoring was paused in between");
  assert.equal(uptime("svc", NOW).seenSince, NOW - 10 * MIN);
});

test("a failed read is unobserved time, not downtime, and doesn't restart the clock", () => {
  reset();
  record("svc", "DOWN", NOW - 60 * MIN);
  record("svc", "UP", NOW - 58 * MIN);
  record("svc", "UNKNOWN", NOW - 55 * MIN);
  assert.equal(uptime("svc", NOW - 54 * MIN).since, NOW - 55 * MIN, "unreadable since then");
  record("svc", "UP", NOW - 53 * MIN);
  const u = uptime("svc", NOW - 52 * MIN);
  assert.equal(u.since, NOW - 58 * MIN);
  assert.deepEqual([u.coveredMs, u.gapMs, u.pct], [6 * MIN, 2 * MIN, 66.7]);
});

test("a deployment that leaves nothing running is not good uptime; one that keeps serving is", () => {
  reset();
  record("svc", "UP", NOW - 10 * MIN);
  record("svc", "DEPLOYING", NOW - 8 * MIN);
  assert.deepEqual(record("svc", "DEPLOYING", NOW - 6 * MIN, false), { exact: true }, "worth keeping, though the state is the same");
  record("svc", "UP", NOW - 4 * MIN);
  const u = uptime("svc", NOW);
  assert.deepEqual([u.pct, u.since], [80, NOW - 4 * MIN]);
  // The same after a restart.
  const rows: Transition[] = [{ at: NOW - 10 * MIN, state: "UP" }, { at: NOW - 8 * MIN, state: "DEPLOYING", exact: true }, { at: NOW - 6 * MIN, state: "DEPLOYING", exact: true, serving: false }, { at: NOW - 4 * MIN, state: "UP", exact: true }];
  const h = historyOf(rows, [[NOW - 10 * MIN, NOW]], NOW, 24 * 60 * MIN);
  assert.equal(h.pct, 80);
  assert.deepEqual(h.changes.map((x) => [x.state, (NOW - x.at) / MIN]), [["UP", 4], ["DEPLOYING", 8], ["UP", 10]]);
});

test("after a restart, a state that didn't change is not written again", () => {
  reset();
  restore("svc", [], ["UP", NOW - 600 * MIN, true], { at: NOW - 600 * MIN, state: "UP" });
  assert.equal(record("svc", "UP", NOW), undefined);
  assert.equal(uptime("svc", NOW).since, NOW - 600 * MIN);
});

test("after a restart, readable again is written: the last stored row said unreadable", () => {
  reset();
  const rows: Transition[] = [{ at: NOW - 600 * MIN, state: "UP" }, { at: NOW - 400 * MIN, state: "UNKNOWN", exact: true }];
  restore("svc", rebuild(rows, [[NOW - 600 * MIN, NOW - 390 * MIN]], NOW), sinceIn(rows), rows.at(-1));
  assert.deepEqual(record("svc", "UP", NOW - 10 * MIN), { exact: false });
  assert.equal(record("svc", "UP", NOW - 5 * MIN), undefined);
  assert.equal(uptime("svc", NOW).seenSince, NOW - 600 * MIN, "the state itself never changed");
  const h = historyOf([...rows, { at: NOW - 10 * MIN, state: "UP" }], [[NOW - 600 * MIN, NOW - 390 * MIN], [NOW - 10 * MIN, NOW]], NOW, 24 * 60 * MIN);
  assert.deepEqual([h.changes[0].state, h.bars.at(-1), h.coveredMs], ["UP", "UP", 210 * MIN]);
});
