// The status line: which part of the logs is on screen, in words. It never claims more than was read.
import { asOf, dayKey, zone } from "../../lib/client/format.ts";
import type { Zone } from "../../lib/client/clock-zone.ts";
import { groupBy } from "../../lib/log-targets.ts";
import type { TimeRange } from "../../lib/timerange.ts";
import type { LogPage, LogRetention, LogWindow } from "../../lib/types.ts";
import type { Older } from "./readers.ts";

const count = (n: number) => n.toLocaleString("en-US");
export const plural = (n: number, one: string, many = `${one}s`) => `${count(n)} ${n === 1 ? one : many}`;

// "21 Dec 14:00 to 15:00 IST" · "14:00 to 15:00 IST" today · "21 Dec 14:00 to today 14:00 IST". Seconds only for a window
// that needs them.
export function windowText(w: LogWindow, now = Date.now(), z?: Zone): string {
  const short = w.to - w.from < 120_000;
  const seconds = (ms: number) => (short ? `:${String(new Date(ms).getUTCSeconds()).padStart(2, "0")}` : "");
  const at = (ms: number) => {
    const text = asOf(ms, now, z), name = zone(ms, z);
    return `${name && text.endsWith(name) ? text.slice(0, -name.length - 1) : text}${seconds(ms)}`;
  };
  const from = at(w.from), to = at(w.to);
  return `${from} to ${dayKey(w.from, z) === dayKey(w.to, z) ? to.split(" ").pop() : endsToday(w, now, z) ? `today ${to}` : to} ${zone(w.to, z)}`.trim();
}

// Whether the window began on another day and ends today, whose times come without a day: "21:24" alone would read as the
// evening it began.
export const endsToday = (w: LogWindow, now = Date.now(), z?: Zone) => dayKey(w.from, z) !== dayKey(w.to, z) && dayKey(w.to, z) === dayKey(now, z);

export interface Coverage {
  live: boolean;
  services: number; // 0 for a log group
  loaded: number; // lines held
  matched?: number; // lines in the whole window that match, when it was counted
  covered?: LogWindow; // the stretch the loaded lines hold completely
  window?: LogWindow;
  older: Older;
  failed: number; // services left out
  deleted?: boolean; // the beginning of the range is no longer kept, for one of them at least
}

// The parts of the status line, in order.
export function coverageText(c: Coverage, now = Date.now(), z?: Zone): string[] {
  if (c.live) {
    const since = c.covered && `all lines since ${asOf(c.covered.from, now, z)}`;
    return ["Live", ...(c.services > 1 ? [plural(c.services, "service")] : []), ...(since ? [since] : []), `${plural(c.loaded, "line")} loaded`];
  }
  const total = c.matched !== undefined && c.matched > c.loaded ? `${count(c.loaded)} of ${plural(c.matched, "line")}` : plural(c.loaded, "line");
  const rest = c.older === "full" ? "as many as the browser holds: choose a shorter range to see the older ones"
    : c.older !== "none" ? "older lines load as you scroll up"
    : c.failed ? `incomplete: ${plural(c.failed, "source")} not read` : c.deleted ? "all that is still kept" : "all read";
  return [total, ...(c.window ? [windowText(c.window, now, z)] : []), rest];
}

export type NameOf = (service: string, container?: string) => string;

// "Billing", or "Billing / pdf" for one of its containers. The container named like its service goes by the service's name
// alone, unless the service has others: "Billing: no lines" beside lines of its second container would be untrue.
export function namesOf(services: { id: string; name: string; containers?: { name: string }[] }[]): NameOf {
  const of = new Map(services.map((s) => [s.id, s]));
  return (service, container) => {
    const s = of.get(service), name = s?.name ?? service;
    return container && (container !== service || (s?.containers?.length ?? 0) > 1) ? `${name} / ${container}` : name;
  };
}

// "Billing keeps 7 days of logs: nothing before 15 Dec 21:28 IST", one sentence per retention.
export function keptText(kept: LogRetention[], nameOf: NameOf, now = Date.now(), z?: Zone): string[] {
  return [...groupBy(kept, (k) => k.days)].map(([days, list]) => {
    const who = list.map((k) => nameOf(k.service, k.container));
    return `${who.join(", ")} ${who.length === 1 ? "keeps" : "keep"} ${plural(days, "day")} of logs: nothing before ${asOf(list[0].from, now, z)}`;
  });
}

// Whether a wider range could hold lines that this one, which has none, doesn't: not when it only reaches further into what
// every one of its services has deleted.
export function widerHelps(wider: TimeRange, kept: LogRetention[] | undefined, quiet: LogPage["quiet"]): boolean {
  if (!kept?.length || quiet.some((q) => !kept.some((k) => k.service === q.service && k.container === q.container))) return true;
  return wider.kind === "between" && wider.to > Math.min(...kept.map((k) => k.from));
}

// "worker: no lines since 13:40 IST, last one 12:04 IST", for the services without a line on screen. `filtered`: they may well
// have others. `since`: where Live's lines begin; a range is spoken of as a whole.
export function quietText(quiet: LogPage["quiet"], nameOf: NameOf, o: { filtered?: boolean; since?: number }, now = Date.now(), z?: Zone): string {
  const none = o.filtered ? "no matching lines" : `no lines${o.since === undefined ? "" : ` since ${asOf(o.since, now, z)}`}`;
  return quiet.map((q) => `${nameOf(q.service, q.container)}: ${none}${q.lastAt && !o.filtered ? `, last one ${asOf(q.lastAt, now, z)}` : ""}`).join(" · ");
}
