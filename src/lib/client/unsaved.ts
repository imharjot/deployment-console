"use client";
// Typed work that isn't saved yet (a variables draft, a note) lives in a panel and goes with it. Every way out of the
// panel comes through here first: openResource (closing it, another resource), a push to another page, and, in
// useUnsaved (components/confirm.tsx), links, Back and closing the tab. Nothing dirty: `go` runs at once.
import { useRouter } from "next/navigation";
import { useMemo } from "react";

export interface LeaveGuard {
  ask(go: () => void): void; // asks, and runs `go` once the person agrees to lose the work
  onPop(e: PopStateEvent): void; // Back or Forward was pressed
}
const guards: LeaveGuard[] = [];
// A window's own events reach its listeners in the order they were added, whatever their phase. This one is added when
// the app loads, before Next's: a guard can keep the panel by stopping the event before Next follows it.
if (typeof window !== "undefined") window.addEventListener("popstate", (e) => guards.at(-1)?.onPop(e));

// Whether two addresses show the same panel on the same page; moving between them (another tab of it) loses nothing.
export const samePanel = (a: { pathname: string; search: string }, b: { pathname: string; search: string }) => {
  const [p, q] = [new URLSearchParams(a.search), new URLSearchParams(b.search)];
  return a.pathname === b.pathname && p.get("r") === q.get("r") && p.get("env") === q.get("env");
};

// Runs `go`, after asking when it would lose unsaved work. `href`: where it leads.
export function leave(go: () => void, href?: string) {
  const guard = guards.at(-1);
  if (!guard || (href !== undefined && samePanel(new URL(href, window.location.href), window.location))) go();
  else guard.ask(go);
}

// Registers what asks before unsaved work is lost; returns how to unregister it.
export function guardLeave(guard: LeaveGuard): () => void {
  guards.push(guard);
  return () => void guards.splice(guards.indexOf(guard), 1);
}

// The router for navigation from code (the palette, a keyboard shortcut) that can happen while a panel is open.
export function useLeavingRouter(): { push(href: string): void } {
  const router = useRouter();
  return useMemo(() => ({ push: (href: string) => leave(() => router.push(href), href) }), [router]);
}
