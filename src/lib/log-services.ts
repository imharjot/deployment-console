// Which services the Logs page opens on when the link doesn't say. Pure, shared by the page and GET /api/logs/services.
import { STATE_RANK } from "./status.ts";
import type { State } from "./types.ts";

export interface LogService {
  id: string;
  name: string;
  state?: State; // the sampler's last value; absent before its first pass
  self?: boolean; // the console's own service
  containers?: { name: string; why?: string }[]; // when it has several: each one's logs open as "<id>/<name>", unless `why` says they can't
}

// The services the page chose itself ("" = none), after a render that shows `key`. They are not something to remember, or
// the first unhealthy service would stay the default for good. Anything else shown was chosen by a person or a link, and
// from then on the page's own choice is one too when they come back to it.
export const pagesOwnChoice = (own: string, key: string, chosen: boolean): string => (!chosen || own === key ? key : "");

// Whether the log API would take this choice: "all", a service, or one of its containers ("api/pdf").
function known(services: readonly LogService[], id: string): boolean {
  const [service, container] = id.split("/");
  const s = services.find((x) => x.id === service);
  return id === "all" ? services.length > 0 : !!s && (!container || !s.containers || s.containers.some((c) => c.name === container && !c.why));
}

// What the page shows: the services the link asks for that exist, else the ones read last, else the default. `gone` are those
// it asked for that don't exist. A list that hasn't come yet, or came empty, says nothing against the link: the log API itself
// answers for it, and a view that is following a service never disappears because a list did.
export function shownServices(
  services: readonly LogService[] | undefined, asked: readonly string[], last: () => readonly string[],
): { ids: string[]; gone: string[]; chosen: boolean } {
  if (!services?.length) return { ids: [...asked], gone: [], chosen: asked.length > 0 };
  const there = asked.filter((id) => known(services, id)), gone = asked.filter((id) => !there.includes(id));
  if (there.length) return { ids: there, gone, chosen: true };
  const kept = last().filter((id) => known(services, id));
  return { ids: kept.length ? kept : defaultLogServices(services, []), gone, chosen: false };
}

const BROKEN: ReadonlySet<State | undefined> = new Set<State>(["DOWN", "DEGRADED"]);

// The ones read last in this environment, else the worst service that is down or degraded, else the first in the list. One
// service, not all of them merged: each adds CloudWatch reads and noise. Never the console's own, unless it is all there is.
export function defaultLogServices(services: readonly LogService[], last: readonly string[]): string[] {
  const kept = last.filter((id) => services.some((s) => s.id === id));
  if (kept.length) return kept;
  const others = services.filter((s) => !s.self);
  const broken = others.filter((s) => BROKEN.has(s.state)).sort((a, b) => STATE_RANK[a.state!] - STATE_RANK[b.state!]);
  const pick = broken[0] ?? others[0] ?? services[0];
  return pick ? [pick.id] : [];
}
