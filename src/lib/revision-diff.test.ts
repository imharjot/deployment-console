// What a rollback takes back besides the code: names only, in the direction of the switch.
import { test } from "node:test";
import assert from "node:assert/strict";
import { diffText, revisionDiff, switchWarning, type RevisionParts } from "./revision-diff.ts";

const env = (vars: Record<string, string>, secrets: Record<string, string> = {}, files: string[] = [], container = "worker") => ({
  container, files,
  environment: Object.entries(vars).map(([name, value]) => ({ name, value })),
  secrets: Object.entries(secrets).map(([name, valueFrom]) => ({ name, valueFrom })),
});
const live: RevisionParts = { image: "acme/jobs:0ff9f91", cpu: "256", memory: "512", env: [env({ LOG_LEVEL: "warn-SENTINEL", PORT: "80", FLAG: "on" }, { DB: "/acme/db" })] };

test("two revisions of the same code that differ in a variable don't look the same", () => {
  const d = revisionDiff({ ...live, env: [env({ LOG_LEVEL: "info-SENTINEL", PORT: "80", OLD: "1" }, { DB: "/acme/db-old" })] }, live);
  assert.deepEqual([d.image, d.changed, d.added, d.removed], [false, ["DB", "LOG_LEVEL"], ["OLD"], ["FLAG"]]);
  assert.equal(diffText(d), "Same image as live · changes DB, LOG_LEVEL · adds OLD · removes FLAG");
  assert.equal(switchWarning(d), "The image stays the same. This revision differs from the running one: changes DB, LOG_LEVEL, adds OLD, removes FLAG.");
  assert.ok(!JSON.stringify([d, diffText(d)]).includes("SENTINEL"), "names, never values");
});

test("other code with the same settings warns of nothing; size and the other containers count", () => {
  const code = revisionDiff({ ...live, image: "acme/jobs:1a2b3c4" }, live);
  assert.equal(diffText(code), "Another image · same variables, CPU and memory");
  assert.equal(switchWarning(code), undefined);
  const both = [{ name: "worker", image: "a" }, { name: "proxy", image: "p:1" }];
  const d = revisionDiff({ ...live, image: "acme/jobs:1a2b3c4", cpu: "512", memory: undefined, containers: both }, { ...live, containers: [both[0], { name: "proxy", image: "p:2" }] }, "worker");
  assert.equal(diffText(d), "Another image · CPU 256 → 512 · memory 512 → unset · another image of proxy");
  assert.match(switchWarning(d)!, /^Not only the code changes/);
  assert.equal(diffText(revisionDiff(live, live)), "Same image as live · same variables, CPU and memory");
});

test("a container's own limits count beside the task's", () => {
  const sized = (memory?: number, memoryReservation?: number, cpu?: number): RevisionParts => ({ ...live, memory: "2048", containers: [{ name: "worker", image: live.image, memory, memoryReservation, cpu }, { name: "proxy", image: "p:1", memory: 64 }] });
  const d = revisionDiff(sized(256), sized(2048), "worker");
  assert.equal(diffText(d), "Same image as live · worker memory limit 2048 → 256");
  assert.match(switchWarning(d)!, /differs from the running one: worker memory limit 2048 → 256\.$/);
  assert.equal(diffText(revisionDiff(sized(undefined, 64), sized(undefined, 1024), "worker")), "Same image as live · worker memory reservation 1024 → 64");
  assert.equal(diffText(revisionDiff(sized(2048, undefined, 256), sized(2048), "worker")), "Same image as live · worker CPU unset → 256");
  assert.equal(diffText(revisionDiff(sized(2048), sized(2048), "worker")), "Same image as live · same variables, CPU and memory");
  // Without a size of the task, the main container's limit stands for it: said once.
  assert.equal(diffText(revisionDiff({ ...sized(256), memory: "256" }, { ...sized(512), memory: "512" }, "worker")), "Same image as live · memory 512 → 256");
  // Another container that only one of the two has is said as an image, not as limits too.
  assert.equal(diffText(revisionDiff({ ...sized(256), containers: sized(256).containers!.slice(0, 1) }, sized(256), "worker")), "Same image as live · another image of proxy");
});

test("variables that couldn't be read are not called the same", () => {
  const d = revisionDiff({ ...live, env: undefined }, live);
  assert.equal(diffText(d), "Same image as live · variables couldn't be compared");
  assert.match(switchWarning(d)!, /couldn't be read/);
});

test("the same name in two containers, an env file, and a long list", () => {
  const two = (v: string) => [env({ LOG: "x" }), env({ LOG: v }, {}, ["arn:aws:s3:::acme/app.env"], "proxy")];
  const d = revisionDiff({ ...live, env: two("a") }, { ...live, env: [env({ LOG: "x" }), env({ LOG: "b" }, {}, [], "proxy")] });
  assert.deepEqual([d.changed, d.added], [["LOG"], ["app.env"]]);
  const many = Object.fromEntries("ABCDEF".split("").map((n) => [n, "1"]));
  assert.match(diffText(revisionDiff({ ...live, env: [env(many)] }, { ...live, env: [env({})] })), /adds A, B, C, D and 2 more/);
});
