// The time zone every time in the console is shown in: the viewer's own, or UTC. One preference for the whole browser,
// switched in the time-range control and shared by labels, charts and log lines.
import { useSyncExternalStore } from "react";

export type Zone = "local" | "utc";

const KEY = "console.zone";
const subs = new Set<() => void>();
let current: Zone | undefined;

const read = (): Zone => {
  try {
    return localStorage.getItem(KEY) === "utc" ? "utc" : "local";
  } catch {
    return "local"; // storage blocked: this page only
  }
};

// The preference now, for formatting outside a component. The server has no viewer, so it writes UTC.
export function getZone(): Zone {
  if (typeof window === "undefined") return "utc";
  return (current ??= read());
}

function announce(z: Zone) {
  current = z;
  subs.forEach((f) => f());
}

export function setZone(z: Zone) {
  try {
    if (z === "utc") localStorage.setItem(KEY, z);
    else localStorage.removeItem(KEY);
  } catch {
    /* storage blocked: applies to this page only */
  }
  announce(z);
}

// Another tab changed it (key null: the storage was cleared).
const onStorage = (e: StorageEvent) => (e.key === KEY || e.key === null) && announce(read());

function subscribe(cb: () => void) {
  if (!subs.size) window.addEventListener("storage", onStorage);
  subs.add(cb);
  return () => {
    subs.delete(cb);
    if (!subs.size) window.removeEventListener("storage", onStorage);
  };
}

// The preference as state: the component re-renders when it changes. UTC while hydrating, like the server's HTML.
export const useZone = (): Zone => useSyncExternalStore(subscribe, getZone, () => "utc" as const);
