"use client";
// Which page is on screen. The address says it, except for "/", which shows the home page the person chose, or the Overview
// when a link asks for it. Only src/components/dashboards/home.tsx knows which, so it says so here, and the shell and the
// palette take the title and the switches of that page.
import { usePathname } from "next/navigation";
import { useEffect, useSyncExternalStore } from "react";
import type { HomeTarget } from "@/lib/dashboards";
import { pathShown } from "@/lib/nav";

type Home = HomeTarget["kind"];
let home: Home | undefined;
const listeners = new Set<() => void>();
const subscribe = (cb: () => void) => {
  listeners.add(cb);
  return () => void listeners.delete(cb);
};
const show = (h: Home | undefined) => {
  home = h;
  for (const cb of listeners) cb();
};

// Says that "/" shows this instead of the Overview, for as long as the caller is mounted; undefined says nothing.
export function useShowsAtHome(h: Home | undefined) {
  useEffect(() => {
    if (!h) return;
    show(h);
    return () => show(undefined);
  }, [h]);
}

// The path of the page on screen: "/incident" while "/" shows the Incident view.
export function useShownPath(): string {
  const path = usePathname();
  return pathShown(path, useSyncExternalStore(subscribe, () => home, () => undefined));
}
