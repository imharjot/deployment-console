import { test } from "node:test";
import assert from "node:assert/strict";
import { IDLE_AFTER_MS, PENDING_SYNC_MS, QUICK_RETRIES, isActive, nextSyncDelay, syncIntervalMs, pauseWorthTelling } from "./sync-rules.ts";

test("CONSOLE_SYNC_MINUTES: 1–60 whole minutes, default 5", () => {
  assert.equal(syncIntervalMs({}), 5 * 60_000);
  assert.equal(syncIntervalMs({ CONSOLE_SYNC_MINUTES: "1" }), 60_000);
  assert.equal(syncIntervalMs({ CONSOLE_SYNC_MINUTES: " 60 " }), 3_600_000);
  for (const bad of ["0", "61", "2.5", "-3", "five", ""]) assert.equal(syncIntervalMs({ CONSOLE_SYNC_MINUTES: bad }), 5 * 60_000, bad);
});

test("active for 15 minutes after the last request; never active before the first one", () => {
  const now = 10 * IDLE_AFTER_MS;
  assert.equal(isActive(0, now), false);
  assert.equal(isActive(now - IDLE_AFTER_MS, now), true);
  assert.equal(isActive(now - IDLE_AFTER_MS - 1, now), false);
});

test("pace: active → interval; idle → paused; a pending change → 30 s whoever is looking", () => {
  const now = 10 * IDLE_AFTER_MS;
  const intervalMs = 5 * 60_000;
  assert.equal(nextSyncDelay({ lastActiveAt: now - 1000, pending: 0, failed: 0, intervalMs, now }), intervalMs);
  assert.equal(nextSyncDelay({ lastActiveAt: now - IDLE_AFTER_MS - 1, pending: 0, failed: 0, intervalMs, now }), null);
  assert.equal(nextSyncDelay({ lastActiveAt: 0, pending: 0, failed: 0, intervalMs, now }), null);
  assert.equal(nextSyncDelay({ lastActiveAt: 0, pending: 2, failed: 0, intervalMs, now }), PENDING_SYNC_MS);
  assert.equal(nextSyncDelay({ lastActiveAt: now, pending: 1, failed: 0, intervalMs: 10_000, now }), 10_000); // never slower than the interval
});

test("a sync with an unreadable part is tried again after 30 s, a few times, and never while paused", () => {
  const now = 10 * IDLE_AFTER_MS;
  const o = { lastActiveAt: now - 1000, pending: 0, intervalMs: 5 * 60_000, now };
  assert.equal(nextSyncDelay({ ...o, failed: 1 }), PENDING_SYNC_MS);
  assert.equal(nextSyncDelay({ ...o, failed: QUICK_RETRIES }), PENDING_SYNC_MS);
  assert.equal(nextSyncDelay({ ...o, failed: QUICK_RETRIES + 1 }), o.intervalMs, "a permission that is missing stays missing");
  assert.equal(nextSyncDelay({ ...o, failed: 1, lastActiveAt: 0 }), null);
});

test("a pause is told once it is longer than the normal pace: starting up, or coming back at once, missed nothing", () => {
  assert.equal(pauseWorthTelling(undefined, 1_000_000, 300_000), undefined);
  assert.equal(pauseWorthTelling(1_000_000, 1_000_240, 300_000), undefined, "the wait for the first request after a start");
  assert.equal(pauseWorthTelling(1_000_000, 1_300_000, 300_000), undefined);
  assert.deepEqual(pauseWorthTelling(1_000_000, 1_300_001, 300_000), { from: 1_000_000, to: 1_300_001 });
});
