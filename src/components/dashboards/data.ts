"use client";
// Data for dashboards and their widgets. Every key here is namespaced (["dash", url]) so it never shares an SWR cache
// entry with another component that reads the same URL into a different shape (the palette lists /api/dashboards as
// an array, the stars read /api/pins as { pins } | null). Each value carries the time it loaded, which is what a
// widget's freshness banner reports when its API sends no freshness of its own (R21).
import { useSearchParams } from "next/navigation";
import { useCallback, useMemo } from "react";
import useSWR, { useSWRConfig } from "swr";
import { ApiError, getJson } from "@/lib/client/api";
import { failedAt as shellFailedAt, loadedAt, SHELL_POLLED, type EnvListItem } from "@/lib/client/env";
import { useRegionFilter, type RegionFilter } from "@/lib/client/region";
import { writeSearch } from "@/lib/client/url-state";
import { useClockAt } from "@/components/ui";
import type { Prefs } from "@/lib/dashboards";
import { ISSUES_STALE_MS, issuesStatus } from "@/lib/issues-status";
import { last, rangeToParams, readRange, type TimeRange } from "@/lib/timerange";
import type { Issue } from "@/lib/types";

export interface Stamped<T> {
  value: T;
  at: number; // when it loaded
}

// Last failure per URL, for "last refresh failed 20 s ago".
const failedAt = new Map<string, number>();

async function stamped<T>([, url]: readonly [string, string]): Promise<Stamped<T>> {
  try {
    const value = await getJson<T>(url);
    failedAt.delete(url);
    return { value, at: Date.now() };
  } catch (e) {
    failedAt.set(url, Date.now());
    throw e;
  }
}

export const dashKey = (url: string) => ["dash", url] as const;

// The shell's entry for a URL it polls anyway (SHELL_POLLED): no first fetch or polling from here. Focus and reconnect
// stay on: SWR hands those to a key's first hook only, and a widget's hooks subscribe before the shell's.
const PASSIVE = { refreshInterval: 0, revalidateOnMount: false, revalidateIfStale: false };

// One API read for a widget or page. `data` stays the last good value when a refresh fails (`error` is then set too).
// /api/envs and /api/issues come from the shell's own polls (loadedAt is when they last loaded): read under
// ["dash", url] too, each went out twice in the same second.
export function useApi<T>(url: string | null, refreshMs = 30_000) {
  const shell = url !== null && Object.hasOwn(SHELL_POLLED, url) ? url : null;
  const s = useSWR<T, Error>(shell, shell ? (SHELL_POLLED[shell] as (url: string) => Promise<T>) : null, PASSIVE);
  const r = useSWR<Stamped<T>, Error, readonly [string, string] | null>(url && !shell ? dashKey(url) : null, stamped, {
    refreshInterval: refreshMs,
    revalidateOnFocus: false,
  });
  if (shell) return { data: s.data, at: loadedAt(shell), error: s.error, failedAt: s.error ? shellFailedAt(shell) : undefined, isLoading: s.isLoading, reload: () => s.mutate() };
  return {
    data: r.data?.value,
    at: r.data?.at,
    error: r.error,
    failedAt: url && r.error ? failedAt.get(url) : undefined,
    isLoading: r.isLoading,
    reload: () => r.mutate(),
  };
}

// The open issues with what their list is worth: an empty one is "no issues" only when everything was read lately.
export function useIssues() {
  const r = useApi<Issue[]>("/api/issues", 15_000);
  const envs = useApi<EnvListItem[]>("/api/envs", 15_000).data;
  const now = useClockAt(() => (r.at ? r.at + ISSUES_STALE_MS : undefined)); // once, when the answer turns old
  const issues = Array.isArray(r.data) ? r.data : undefined;
  return { ...r, issues: issues ?? [], envs: envs ?? [], status: issuesStatus({ issues, at: r.at, failed: !!r.error, envs }, now) };
}

// The one time range of a board, when someone set it, in the URL like every page's (?range=6h, ?from= and ?to=). Without
// one each widget shows its own window; undefined takes it away again.
export function useBoardRange(): [range: TimeRange | undefined, set: (r: TimeRange | undefined) => void, problem?: string] {
  const params = useSearchParams();
  const { range, problem } = readRange(params, last(360));
  const asked = JSON.stringify(["range", "from", "to", "minutes"].some((k) => params.get(k)) ? range : null);
  const set = useCallback((r: TimeRange | undefined) => {
    const p = new URLSearchParams();
    rangeToParams(p, r);
    writeSearch({ range: p.get("range"), from: p.get("from"), to: p.get("to"), minutes: null });
  }, []);
  return [useMemo(() => (JSON.parse(asked) as TimeRange | null) ?? undefined, [asked]), set, problem];
}

// How often a widget reads a range again: never once the range has ended, because nothing in it changes any more.
export const refreshOf = (range: TimeRange, everyMs: number) => (range.kind === "last" || range.to > Date.now() - 120_000 ? everyMs : 0);

// Revalidate every namespaced read whose URL starts with one of these prefixes (after a write).
export function useRefresh() {
  const { mutate } = useSWRConfig();
  return (...prefixes: string[]) =>
    mutate((k) => Array.isArray(k) && k[0] === "dash" && typeof k[1] === "string" && prefixes.some((p) => (k[1] as string).startsWith(p)));
}

// An error that keeps the JSON body (a 409's current dashboard, a 400's problems).
export class SendError extends ApiError {
  body: Record<string, unknown> | null;
  constructor(status: number, message: string, body: Record<string, unknown> | null) {
    super(status, message);
    this.body = body;
  }
}

export async function send<T>(method: "POST" | "PATCH" | "DELETE", url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: { Accept: "application/json", "x-console-csrf": "1", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const parsed = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok) throw new SendError(res.status, typeof parsed?.error === "string" ? parsed.error : `HTTP ${res.status}`, parsed);
  return parsed as T;
}

export const PREFS_URL = "/api/me/prefs";

// The person's preferences; null when the API isn't there (an older server) — the home page then stays the Overview.
export function usePrefs() {
  const r = useApi<Prefs>(PREFS_URL, 0);
  const refresh = useRefresh();
  const set = async (patch: Partial<Record<keyof Prefs, string | null>>) => {
    const next = await send<Prefs>("PATCH", PREFS_URL, patch);
    await refresh(PREFS_URL);
    return next;
  };
  return { prefs: r.data, error: r.error, isLoading: r.isLoading, set };
}

// The global region filter as the shell last set it (useRegionFilter follows changes made anywhere on the page).
export function useRegionNow(): RegionFilter {
  return useRegionFilter().region;
}
