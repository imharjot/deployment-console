// What one more look at a resource means: whether its state changed since the last look that counted, and whether that is
// worth an alert. Every read of an environment goes through here, the background sync's and an open page's alike, in the
// order they were made, so the header, the pages, the event stream and the alerts tell one story and nothing is said
// twice. Pure: src/lib/server/console.ts keeps the result per resource.
import type { Transition } from "./history.ts";
import type { State } from "./types.ts";

export interface Seen {
  state: State; // the last state that counted
  before?: State; // while that is UNKNOWN: the last one that was known
  unreadAt?: number; // reading it failed once at this time: not a change until it fails again
  incident?: number; // when the problem began that people were alerted to and that isn't over
  reached?: Level; // the worst it has been
}
type Level = "down" | "degraded";
// reached: how bad the incident had been before this, so what was said of it already. None: it begins with this one. Who
// hears of a change within an incident depends on what they were told (createGate in ./plugins/events.ts).
export type Alert = { reached?: Level } & ({ type: Level } | { type: "recovered"; since: number });

// A failed read is told to nobody until a later one fails too: the next look is 10 s (a page) or 30 s (the sync) away.
export const UNREAD_CONFIRM_MS = 8_000;

const DELIBERATE = new Set<State>(["STOPPED", "BOX_STOPPED"]);

// No `prev`: the first look. There is nothing to compare it with, so it changes nothing and alerts nobody.
export function observe(prev: Seen | undefined, state: State, at: number): { next: Seen; previous?: State; alert?: Alert } {
  if (!prev) return { next: { state } };
  const { unreadAt, incident, reached } = prev;
  const open = incident === undefined ? {} : { incident, reached };
  if (state === prev.state) return { next: { state, before: prev.before, ...open } };
  const change = { previous: prev.state };
  if (state === "UNKNOWN") {
    if (unreadAt === undefined || at - unreadAt < UNREAD_CONFIRM_MS) return { next: { ...prev, unreadAt: unreadAt ?? at } };
    return { next: { state, before: prev.state, ...open }, ...change };
  }
  if (state === prev.before) return { next: { state, ...open }, ...change }; // readable again, and as it was: no news
  if (state === "DOWN" || state === "DEGRADED") {
    const type = state === "DOWN" ? "down" : "degraded";
    return { next: { state, incident: incident ?? at, reached: reached === "down" ? reached : type }, ...change, alert: { type, ...(reached ? { reached } : {}) } };
  }
  // Over once it is up, whatever came in between (a deployment, a failed read); ended quietly when someone stopped it.
  if (state === "UP") return { next: { state }, ...change, ...(incident !== undefined ? { alert: { type: "recovered", since: incident, reached } } : {}) };
  return { next: { state, ...(DELIBERATE.has(state) ? {} : open) }, ...change };
}

// The same after a restart, from the persisted state changes (oldest first): an open incident stays open, and a change
// that happened while the console was down is still a change.
export const seenIn = (rows: Transition[]): Seen | undefined =>
  rows.filter((r) => r.state !== "UNKNOWN").reduce<Seen | undefined>((seen, r) => observe(seen, r.state, r.at).next, undefined);
