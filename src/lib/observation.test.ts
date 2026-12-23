import { test } from "node:test";
import assert from "node:assert/strict";
import { UNREAD_CONFIRM_MS, observe, seenIn, type Seen } from "./observation.ts";
import type { State } from "./types.ts";

const SHORT: Record<string, State> = { U: "UP", X: "DOWN", G: "DEGRADED", R: "DEPLOYING", S: "STOPPED", B: "BOX_STOPPED", "?": "UNKNOWN" };

// One look every 10 s; what each one said: a change "previous>state", and an alert.
function story(looks: string, step = 10_000): string {
  let seen: Seen | undefined;
  return [...looks].map((c, i) => {
    const r = observe(seen, SHORT[c], i * step);
    seen = r.next;
    return [r.previous ? `${r.previous}>${SHORT[c]}` : "", r.alert ? `!${r.alert.type}${r.alert.type === "recovered" ? `@${r.alert.since / step}` : ""}${r.alert.reached ? `(${r.alert.reached})` : ""}` : ""].filter(Boolean).join(" ") || ".";
  }).join(" | ");
}

const cases: [name: string, looks: string, want: string][] = [
  ["the first look alerts nobody, nor does recovering from it", "XXU", ". | . | DOWN>UP"],
  ["down, then up", "UXXU", ". | UP>DOWN !down | . | DOWN>UP !recovered@1(down)"],
  ["the fix was a deployment", "UXRRU", ". | UP>DOWN !down | DOWN>DEPLOYING | . | DEPLOYING>UP !recovered@1(down)"],
  ["degraded, worse, deployed, up: one recovery, counted from the start", "UGXRU", ". | UP>DEGRADED !degraded | DEGRADED>DOWN !down(degraded) | DOWN>DEPLOYING | DEPLOYING>UP !recovered@1(down)"],
  ["a crash loop: every further alert says how bad this incident has been", "UXGXRG", ". | UP>DOWN !down | DOWN>DEGRADED !degraded(down) | DEGRADED>DOWN !down(down) | DOWN>DEPLOYING | DEPLOYING>DEGRADED !degraded(down)"],
  ["stopped, started and down again is another incident", "UXSX", ". | UP>DOWN !down | DOWN>STOPPED | STOPPED>DOWN !down"],
  ["a deployment is not an incident", "URU", ". | UP>DEPLOYING | DEPLOYING>UP"],
  ["someone stopped it: the incident ends quietly", "UXSU", ". | UP>DOWN !down | DOWN>STOPPED | STOPPED>UP"],
  ["its host was stopped", "UXBU", ". | UP>DOWN !down | DOWN>BOX_STOPPED | BOX_STOPPED>UP"],
  ["one failed read says nothing", "U?U", ". | . | ."],
  ["one failed read in an outage neither ends it nor repeats it", "UX?XU", ". | UP>DOWN !down | . | . | DOWN>UP !recovered@1(down)"],
  ["reads that keep failing are a change, but no alert, and coming back is no recovery", "U???U", ". | . | UP>UNKNOWN | . | UNKNOWN>UP"],
  ["an outage seen again after failed reads is not a second outage", "UX???XU", ". | UP>DOWN !down | . | DOWN>UNKNOWN | . | UNKNOWN>DOWN | DOWN>UP !recovered@1(down)"],
  ["it got worse behind the failed reads", "UG??X", ". | UP>DEGRADED !degraded | . | DEGRADED>UNKNOWN | UNKNOWN>DOWN !down(degraded)"],
];
for (const [name, looks, want] of cases) test(`observe: ${name}`, () => assert.equal(story(looks), want));

test("observe: two requests that hit the same failure are one failed read", () => {
  assert.equal(story("U???", UNREAD_CONFIRM_MS / 4), ". | . | . | .");
});

test("observe: after a restart the open incident and the last known state come back from the stored changes", () => {
  const row = (at: number, state: State) => ({ at, state });
  assert.equal(seenIn([]), undefined);
  assert.deepEqual(seenIn([row(1, "UP"), row(5, "DOWN"), row(7, "UNKNOWN"), row(9, "DEPLOYING")]), { state: "DEPLOYING", incident: 5, reached: "down" });
  assert.deepEqual(seenIn([row(1, "DOWN")]), { state: "DOWN" }, "a first look was never announced");
  const back = observe(seenIn([row(1, "UP"), row(5, "DOWN")]), "UP", 60);
  assert.deepEqual(back.alert, { type: "recovered", since: 5, reached: "down" });
  assert.equal(observe(seenIn([row(1, "UP"), row(5, "DOWN")]), "DOWN", 60).alert, undefined, "still down: said before the restart");
  assert.deepEqual(observe(seenIn([row(1, "UP")]), "DOWN", 60).alert, { type: "down" }, "it went down while the console did");
});
