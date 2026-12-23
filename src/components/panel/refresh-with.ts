"use client";
// What a panel reads about a service besides the overview (its variables, what may be created or scaled) isn't polled.
// It depends on the same things as the service's state and actions, which are: a rollout starting or ending, another
// count. When those change, it is read again. `deployedAt` tells a rollout that began and ended between two looks (the
// overview isn't polled while the browser tab is hidden).
import { useEffect, useRef } from "react";
import type { ResourceView } from "@/lib/types";

export function useRefreshWith(r: ResourceView, refresh: () => unknown) {
  const state = JSON.stringify([r.state, r.actions, r.deployedAt]);
  const read = useRef(state);
  useEffect(() => {
    if (read.current === state) return;
    read.current = state;
    void refresh();
  }, [state, refresh]);
}
