"use client";
// State that lives in the address bar: what a page shows is read from the URL and nowhere else, so a reload, Back, a
// saved view and a shared link all show the same thing. Next keeps useSearchParams in step with history.pushState and
// replaceState, so a write here is seen by every component that reads the parameter, without a navigation.
import { useSearchParams } from "next/navigation";
import { startTransition, useCallback, useOptimistic } from "react";

export interface UrlWrite {
  push?: boolean; // a new history entry, for what Back should close (a drawer, a panel); filters and typing replace
  state?: Record<string, unknown>; // kept with the history entry (window.history.state)
}

// Changes query parameters of the current page; null removes one. Starts from the live address, so several writes in one
// event add up. A write that changes nothing is skipped: it would cancel a navigation that is still loading.
export function writeSearch(patch: Record<string, string | null>, { push, state }: UrlWrite = {}) {
  const u = new URL(window.location.href);
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) u.searchParams.delete(k);
    else u.searchParams.set(k, v);
  }
  if (u.href === window.location.href) return;
  // Not window.history.state: Next takes that for a write of its own, and useSearchParams would keep the old value.
  window.history[push ? "pushState" : "replaceState"](state ?? null, "", u);
}

// One query parameter as state. The fallback is what an absent parameter means and is never written. The new value shows
// at once (a text field can be bound to it) while the page catches up with the URL in a transition.
export function useUrlState(key: string, fallback: string): [string, (value: string, o?: UrlWrite) => void] {
  const [value, show] = useOptimistic(useSearchParams().get(key) ?? fallback);
  const set = useCallback(
    (v: string, o?: UrlWrite) =>
      startTransition(() => {
        show(v);
        writeSearch({ [key]: v === fallback ? null : v }, o);
      }),
    [key, fallback, show],
  );
  return [value, set];
}
