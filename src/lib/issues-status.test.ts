import assert from "node:assert/strict";
import { test } from "node:test";
import { ISSUES_STALE_MS, issuesStatus } from "./issues-status.ts";

const NOW = 1_790_000_000_000;
const envs = [{ sampledAt: NOW - 5_000 }, { sampledAt: NOW - 9_000 }];
const good = { count: 0, at: NOW - 3_000, failed: false, envs };

test("all clear needs a fresh, successful answer about environments that were read", () => {
  assert.equal(issuesStatus(good, NOW), "clear");
  assert.equal(issuesStatus({ failed: false }, NOW), "checking", "nothing answered yet");
  assert.equal(issuesStatus({ failed: true }, NOW), "unknown", "the first request failed");
  assert.equal(issuesStatus({ ...good, failed: true }, NOW), "unknown", "an old empty list kept through a failure");
  assert.equal(issuesStatus({ ...good, at: NOW - ISSUES_STALE_MS }, NOW), "checking", "a tab that was in the background");
  assert.equal(issuesStatus({ ...good, envs: undefined }, NOW), "checking");
  assert.equal(issuesStatus({ ...good, envs: [envs[0], {}] }, NOW), "checking", "the sampler hasn't read one of them yet");
  assert.equal(issuesStatus({ ...good, envs: [] }, NOW), "nothing", "no environment: nothing was checked");
});

test("known issues stay on screen when a refresh fails", () => {
  assert.equal(issuesStatus({ ...good, count: 2 }, NOW), "issues");
  assert.equal(issuesStatus({ ...good, count: 2, failed: true, at: NOW - 600_000 }, NOW), "issues");
});
