"use client";
// The lines for a view: Live or a range, read by the readers of readers.ts and drawn whenever they say something changed.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { getJson } from "@/lib/client/api";
import { readLogs } from "@/lib/client/logs";
import { LEVELS } from "@/lib/loglevel";
import type { Compiled } from "@/lib/logquery";
import type { LogHistogram, LogPage } from "@/lib/types";
import { LiveReader, RangeReader, type FeedState, type Requests } from "./readers";
import { scopeParams, windowOf, type LogScope, type LogView } from "./view";

const requests: Requests = {
  tail: (p, signal) => getJson<LogPage>(`/api/logs/tail?${new URLSearchParams(p)}`, signal),
  older: (p, signal, onPending) => readLogs<LogPage>("older", p, { signal, onPending }),
  range: (p, signal, onPending) => readLogs<LogPage>("range", p, { signal, onPending }),
  histogram: (p, signal) => readLogs<LogHistogram>("histogram", p, { signal }),
};

export interface Feed {
  state: FeedState;
  loadOlder(): void;
  refresh(): void; // Live: ask now; a range: read it again, up to this moment
  clear(): void; // Live only
  restore(): void; // Live only: the newest lines again
}

// `on: false` reads nothing: the view shows something else. Live's lines are kept while a range is looked at, and Live goes on
// from there.
export function useFeed(scope: LogScope, view: LogView, compiled: Compiled | null, on: boolean): Feed {
  const key = JSON.stringify(scopeParams(scope));
  const [live, range] = useMemo(() => {
    const p = JSON.parse(key) as Record<string, string>;
    return [new LiveReader(p, requests), new RangeReader(p, requests)] as const;
  }, [key]);
  const isLive = !view.range;
  const reader = isLive ? live : range;
  const state = useSyncExternalStore(reader.subscribe, () => reader.state, () => reader.state);

  // Nothing is read in a tab nobody looks at.
  useEffect(() => {
    if (!isLive || !on) return;
    const follow = () => (document.hidden ? live.stop() : live.start());
    follow();
    document.addEventListener("visibilitychange", follow);
    return () => {
      document.removeEventListener("visibilitychange", follow);
      live.stop();
    };
  }, [live, isLive, on]);

  const { level } = view;
  useLayoutEffect(() => live.filter({ q: compiled, minLevel: level }), [live, compiled, level]);

  const rangeKey = view.range ? JSON.stringify(view.range) : "";
  const q = compiled ? view.q : "";
  const latest = useRef(compiled);
  useLayoutEffect(() => {
    latest.current = compiled;
  }, [compiled]);
  const [again, setAgain] = useState(0);
  useEffect(() => {
    if (!rangeKey || !on) return;
    const filter = { ...(q ? { q } : {}), ...(level ? { level: LEVELS[level] } : {}) };
    void range.run({ key: rangeKey, window: windowOf(JSON.parse(rangeKey)), filter, preview: { q: latest.current, minLevel: level } });
    return () => range.stop();
  }, [range, rangeKey, q, level, again, on]);

  return {
    state,
    loadOlder: useCallback(() => void reader.loadOlder(), [reader]),
    refresh: useCallback(() => (isLive ? live.retry() : setAgain((n) => n + 1)), [isLive, live]),
    clear: useCallback(() => live.clear(), [live]),
    restore: useCallback(() => live.restore(), [live]),
  };
}
