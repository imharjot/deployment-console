import assert from "node:assert/strict";
import { test } from "node:test";
import { ISSUES_STALE_MS, issuesStatus, pauseToTell } from "./issues-status.ts";

const NOW = 1_790_000_000_000;
const envs = [{ sampledAt: NOW - 5_000 }, { sampledAt: NOW - 9_000 }];
const good = { issues: [], at: NOW - 3_000, failed: false, envs };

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
  assert.equal(issuesStatus({ ...good, issues: [{ state: "UNKNOWN" }, { state: "DOWN" }] }, NOW), "issues");
  assert.equal(issuesStatus({ ...good, issues: [{ state: "DOWN" }], failed: true, at: NOW - 600_000 }, NOW), "issues");
});

test("what couldn't be read is neither an issue nor all clear", () => {
  assert.equal(issuesStatus({ ...good, issues: [{ state: "UNKNOWN" }] }, NOW), "unread");
  assert.equal(issuesStatus({ ...good, envs: [envs[0], { ...envs[1], unread: ["alarms: AccessDenied"] }] }, NOW), "partial");
});

test("a pause is told for an hour after it ended", () => {
  const pause = { from: NOW - 9 * 3_600_000, to: NOW - 5 * 60_000 };
  assert.equal(pauseToTell(pause, NOW), pause);
  assert.equal(pauseToTell(pause, NOW + 55 * 60_000), undefined);
  assert.equal(pauseToTell(null, NOW), undefined, "there was none");
  assert.equal(pauseToTell(pause, 0), undefined, "before the page knows the time");
});
