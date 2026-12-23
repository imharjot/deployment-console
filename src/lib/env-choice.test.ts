import assert from "node:assert/strict";
import { test } from "node:test";
import { chooseEnv, envParam, type EnvChoice } from "./env-choice.ts";

const KNOWN = ["staging", "production", "production-eu"];
const START: EnvChoice = { env: "", url: null };
const none = () => null;
const never = () => assert.fail("the saved choice is only for a tab that shows nothing yet");

test("first load: a link wins, then the last choice, then the first environment", () => {
  assert.equal(chooseEnv(START, "production", KNOWN, () => "staging").env, "production");
  assert.equal(chooseEnv(START, null, KNOWN, () => "production-eu").env, "production-eu");
  assert.equal(chooseEnv(START, null, KNOWN, () => "gone").env, "staging");
  assert.equal(chooseEnv(START, null, KNOWN, none).env, "staging");
  assert.equal(chooseEnv(START, "production", [], none), START, "nothing is chosen before the environments are known");
});

test("following a link to another environment switches to it", () => {
  const on = chooseEnv(START, "staging", KNOWN, none);
  assert.deepEqual(chooseEnv(on, "production", KNOWN, never), { env: "production", url: "production" });
});

test("a link without ?env= keeps this tab's environment, whatever another tab chose last", () => {
  const on = chooseEnv(START, "staging", KNOWN, none);
  const next = chooseEnv(on, null, KNOWN, never);
  assert.equal(next.env, "staging");
  // …and the same ?env= is a new request after that.
  assert.equal(chooseEnv({ ...next, env: "production" }, "staging", KNOWN, never).env, "staging");
});

test("a choice in the header isn't undone by the ?env= the URL still has for a moment", () => {
  const picked: EnvChoice = { env: "production", url: "staging" };
  assert.equal(chooseEnv(picked, "staging", KNOWN, never), picked);
  assert.deepEqual(chooseEnv(picked, "production", KNOWN, never), { env: "production", url: "production" });
});

test("an unknown ?env= keeps the page where it is and says so until a real one is chosen", () => {
  const on = chooseEnv(START, "staging", KNOWN, none);
  const bad = chooseEnv(on, "qa", KNOWN, never);
  assert.deepEqual(bad, { env: "staging", url: "qa", missing: "qa" });
  const rewritten = chooseEnv(bad, "staging", KNOWN, never); // the URL is corrected to what is shown
  assert.equal(rewritten.missing, "qa");
  assert.equal(chooseEnv(rewritten, "production", KNOWN, never).missing, undefined);
  assert.equal(chooseEnv(START, "qa", KNOWN, () => "production").env, "production");
});

test("an environment that disappears while it is shown is replaced, and the page says so", () => {
  const on = chooseEnv(START, "staging", KNOWN, none);
  const gone = chooseEnv(on, "staging", ["production"], () => "staging"); // its region didn't answer, or it was renamed
  assert.deepEqual(gone, { env: "production", url: "staging", missing: "staging" });
  // The URL is corrected to what is shown. Its return is offered, never done behind the person's back.
  const rewritten = chooseEnv(gone, "production", ["production"], never);
  assert.deepEqual(rewritten, { env: "production", url: "production", missing: "staging" });
  assert.equal(chooseEnv(rewritten, "production", KNOWN, never), rewritten);
  assert.deepEqual(chooseEnv(rewritten, "staging", KNOWN, never), { env: "staging", url: "staging" });
  // Also on a page whose URL names none (the cloud map).
  assert.deepEqual(chooseEnv({ env: "qa", url: null }, null, KNOWN, none), { env: "staging", url: null, missing: "qa" });
  assert.equal(chooseEnv(on, "staging", [], never), on, "an empty list is no answer");
});

test("the map, the resources table, the notes and the audit log keep ?env= for their own filter", () => {
  const p = new URLSearchParams("env=production");
  for (const path of ["/map", "/resources", "/notes", "/audit"]) assert.equal(envParam(path, p), null, path);
  for (const path of ["/", "/logs", "/metrics", "/mapping"]) assert.equal(envParam(path, p), "production", path);
  assert.equal(envParam("/", new URLSearchParams("env=")), null);
});
