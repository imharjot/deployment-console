"use client";
import { usePathname, useSearchParams } from "next/navigation";
import { Suspense, createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import useSWR from "swr";
import { chooseEnv, envParam, ownEnvFilter, type EnvChoice } from "@/lib/env-choice";
import type { CapabilityView, EnvInfo, EnvName, EnvOverview, State } from "@/lib/types";
import { ApiError, getJson } from "./api";
import { savedViewHref } from "./format";
import { leave } from "./unsaved";
import { writeSearch } from "./url-state";

// /api/envs adds the newest look at each: when it began, `stale` = nobody has looked lately (its worst is then UNKNOWN),
// and what that look couldn't read.
export type EnvListItem = EnvInfo & { worst?: State; summary?: Record<State, number>; sampledAt?: number; stale?: boolean; staleReason?: string; unread?: string[] };

const Ctx = createContext<{ env: EnvName; setEnv: (e: EnvName) => void; missing?: string; dismissMissing: () => void }>({ env: "", setEnv: () => {}, dismissMissing: () => {} });
const KEY = "console.env";

// When each URL last loaded successfully in this browser (R21): a view that keeps earlier data after a failed refresh
// says how old that data is. Module-level, so every hook sharing a key reads the same time.
const LOADED = new Map<string, number>();
const FAILED = new Map<string, number>(); // the last failed load, until one succeeds
export const loadedAt = (key: string | null | undefined) => (key ? LOADED.get(key) : undefined);
export const failedAt = (key: string | null | undefined) => (key ? FAILED.get(key) : undefined);

// getJson that remembers the time of each successful (and failed) load. Use it as the SWR fetcher of any view that
// shows a freshness banner from kept data.
export async function trackedJson<T>(url: string): Promise<T> {
  try {
    const v = await getJson<T>(url);
    LOADED.set(url, Date.now());
    FAILED.delete(url);
    return v;
  } catch (e) {
    FAILED.set(url, Date.now());
    throw e;
  }
}

// The shell and every page read these two on each render: a body of the wrong shape (a proxy's JSON, an older
// server) becomes an error state instead of a crash deep inside a component.
function shaped<T>(ok: (v: unknown) => boolean) {
  return async (url: string): Promise<T> => {
    const v = await trackedJson<unknown>(url);
    if (!ok(v)) throw new ApiError(502, "Unexpected response from the server. A proxy may be in the way; reload the page.");
    return v as T;
  };
}
const envList = shaped<EnvListItem[]>((v) => Array.isArray(v));
const overview = shaped<EnvOverview>((v) => {
  const o = v as Partial<EnvOverview> | null;
  return !!o && typeof o === "object" && Array.isArray(o.services) && Array.isArray(o.infra);
});

// The shell polls these on every page, with these fetchers. Anything else that reads one (a dashboard widget) shares
// that entry — same key, same fetcher, no polling of its own — instead of fetching the URL again beside it.
export const SHELL_POLLED: Readonly<Record<string, (url: string) => Promise<unknown>>> = { "/api/envs": envList, "/api/issues": trackedJson };

// Discovered environments (sorted by promotion order), refreshed with the sampler's state.
export function useEnvList() {
  return useSWR<EnvListItem[]>("/api/envs", envList, { refreshInterval: 15_000, keepPreviousData: true });
}

// The last choice: this tab's (a reload keeps it, whatever another tab did since), else the browser's.
function savedEnv(): string | null {
  try {
    return sessionStorage.getItem(KEY) ?? localStorage.getItem(KEY);
  } catch {
    return null; // storage blocked
  }
}

// The selected environment is shared by every page, and ?env= decides it on every navigation (src/lib/env-choice.ts has
// the rules). It is settled while rendering, so a page never draws, or asks the server, with the environment of the page
// before it. The prerendered pages have no query: until the browser has it, the children render without an environment.
export function EnvProvider({ children }: { children: ReactNode }) {
  return (
    <Suspense fallback={children}>
      <EnvFromUrl>{children}</EnvFromUrl>
    </Suspense>
  );
}

function EnvFromUrl({ children }: { children: ReactNode }) {
  const path = usePathname();
  const url = envParam(path, useSearchParams());
  const envs = useEnvList().data;
  const [choice, setChoice] = useState<EnvChoice>({ env: "", url: null });
  const next = chooseEnv(choice, url, envs?.map((e) => e.id) ?? [], savedEnv);
  if (next !== choice) setChoice(next);
  const { env, missing } = next;
  useEffect(() => {
    if (!env || missing) return; // a stand-in for a missing environment isn't a choice
    try {
      sessionStorage.setItem(KEY, env);
      localStorage.setItem(KEY, env); // where the next visit starts, also when a link chose it
    } catch {
      /* storage blocked */
    }
  }, [env, missing]);
  // A ?env= that names no environment (renamed, ignored, its region not answering, another console's link): the shell says
  // so, and the URL is corrected to what the page shows. The link's resource goes too: it isn't the one with that name
  // here.
  useEffect(() => {
    if (missing && missing === url) writeSearch({ env, r: null, tab: null, line: null });
  }, [missing, url, env]);
  const setEnv = useCallback(
    (e: EnvName) => {
      const choose = () => setChoice((c) => ({ env: e, url: c.url }));
      if (ownEnvFilter(path)) return choose(); // the page's ?env= is its own filter: its URL and open panel stay
      // The open resource, or log line, belongs to the environment it was opened in.
      leave(() => {
        choose();
        writeSearch({ env: e, r: null, tab: null, line: null });
      });
    },
    [path, setChoice],
  );
  const dismissMissing = useCallback(() => setChoice(({ env, url }) => ({ env, url })), [setChoice]);
  const value = useMemo(() => ({ env, setEnv, missing, dismissMissing }), [env, setEnv, missing, dismissMissing]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export const useEnv = () => useContext(Ctx);

// For a page that shows one environment: puts it in the address when the link there didn't (the sidebar's), so a saved view,
// a copied link and a reload all name it. `on` = false while the page shows something else (a home dashboard).
export function useEnvInUrl(on = true) {
  const { env } = useEnv();
  const named = !!useSearchParams().get("env");
  useEffect(() => {
    if (on && env && !named) writeSearch({ env });
  }, [on, env, named]);
}

// Info for one env (protected flag, label, branch). Unknown while loading → treated as protected (fail safe).
export function useEnvInfo(env: EnvName): EnvListItem | undefined {
  return useEnvList().data?.find((e) => e.id === env);
}

export const overviewKey = (env: EnvName) => (env ? `/api/overview?env=${env}` : null);

// One overview request per env, shared by the canvas, palette and panels (SWR de-dupes by key). Polls every 10 s:
// only the pages that show an overview call this. Without keepPreviousData: another environment that is still loading has
// none, where this one's services, with their buttons, would stand under its name.
export function useOverview(env: EnvName) {
  return useSWR<EnvOverview>(overviewKey(env), overview, { refreshInterval: 10_000 });
}

// The overview if a page already loaded it, never a request of its own (F48): the shell's env dot reads the cache
// and otherwise falls back to the sampler's state from /api/envs.
export function useCachedOverview(env: EnvName) {
  return useSWR<EnvOverview>(overviewKey(env), overview, {
    refreshInterval: 0,
    revalidateOnMount: false,
    revalidateOnFocus: false,
    revalidateIfStale: false,
    revalidateOnReconnect: false,
  });
}

// What the console's AWS identity may change (/api/capability): the shell shows "Read-only AWS access" when it can
// change nothing. Every 5 minutes and on focus; hidden (undefined) when the API is missing or not for this caller.
async function fetchCapability(url: string): Promise<CapabilityView | null> {
  const res = await fetch(url, { cache: "no-store", headers: { Accept: "application/json" } });
  if (res.status === 404 || res.status === 401 || res.status === 403) return null;
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const v = (await res.json().catch(() => null)) as Partial<CapabilityView> | null;
  return v && typeof v.readOnly === "boolean" ? (v as CapabilityView) : null;
}
export function useCapability() {
  return useSWR<CapabilityView | null>("/api/capability", fetchCapability, { refreshInterval: 5 * 60_000, revalidateOnFocus: true }).data ?? undefined;
}

// ---------- saved views and dashboards (b-dashboards' APIs; hidden until they exist) ----------

export interface SavedView {
  id: string;
  name: string;
  kind: "view";
  payload: { path: string; search: string; title?: string };
}
export interface DashboardItem {
  id: string;
  name: string;
}

// null = the API isn't there (404) or isn't for this caller: callers hide whatever depends on it.
async function optionalList<T>(url: string, pick: (v: unknown) => T[] | undefined): Promise<T[] | null> {
  const res = await fetch(url, { cache: "no-store", headers: { Accept: "application/json" } });
  if (res.status === 404 || res.status === 401 || res.status === 403 || res.status === 405) return null;
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const v = (await res.json().catch(() => null)) as unknown;
  return pick(v) ?? null;
}
// A bare array, or the arrays under any of `fields` ({ items }, { mine, team }…) joined: the shapes aren't final yet.
function listOf(v: unknown, fields: string[]): unknown[] | undefined {
  if (Array.isArray(v)) return v;
  if (!v || typeof v !== "object") return undefined;
  const o = v as Record<string, unknown>;
  const lists = fields.filter((f) => Object.hasOwn(o, f) && Array.isArray(o[f])).map((f) => o[f] as unknown[]);
  return lists.length ? lists.flat() : undefined;
}

// Rows whose link isn't a same-origin page are dropped (savedViewHref).
const isView = (x: unknown): x is SavedView => {
  const v = x as SavedView | null;
  return !!v && typeof v.id === "string" && typeof v.name === "string" && savedViewHref(v.payload) !== undefined;
};
const isDashboard = (x: unknown): x is DashboardItem => !!x && typeof (x as DashboardItem).id === "string" && typeof (x as DashboardItem).name === "string";

export const SAVED_VIEWS_KEY = "/api/saved?kind=view";
export function useSavedViews(enabled = true) {
  return useSWR<SavedView[] | null>(enabled ? SAVED_VIEWS_KEY : null, (u: string) => optionalList(u, (v) => listOf(v, ["items", "saved"])?.filter(isView)), { revalidateOnFocus: false, shouldRetryOnError: false, keepPreviousData: true });
}
export function useDashboards(enabled = true) {
  return useSWR<DashboardItem[] | null>(enabled ? "/api/dashboards" : null, (u: string) => optionalList(u, (v) => listOf(v, ["dashboards", "mine", "team"])?.filter(isDashboard)), { revalidateOnFocus: false, shouldRetryOnError: false, keepPreviousData: true });
}
