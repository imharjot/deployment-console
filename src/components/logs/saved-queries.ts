"use client";
// Filters worth keeping: the ones typed lately (this browser), and saved ones (per person, or shared with the team:
// /api/saved, kind "log-query"). Where the API is missing, saving falls back to this browser.
import useSWR from "swr";
import { ApiError, getJson, postJson } from "@/lib/client/api";
import type { LogQueryPayload } from "@/lib/dashboards";

const SAVED = "console.logs.saved", RECENT = "console.logs.recent";
function read<T>(key: string, fallback: T): T {
  try {
    return (JSON.parse(localStorage.getItem(key) ?? "null") as T | null) ?? fallback;
  } catch {
    return fallback;
  }
}
function write(key: string, v: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(v));
  } catch {
    /* storage blocked */
  }
}

export const recentQueries = () => read<string[]>(RECENT, []);
export function rememberQuery(q: string) {
  if (q.trim()) write(RECENT, [q, ...recentQueries().filter((x) => x !== q)].slice(0, 8));
}

export interface BrowserQuery {
  name: string;
  q: string;
}
export const browserQueries = () => read<BrowserQuery[]>(SAVED, []);
export const keepInBrowser = (list: BrowserQuery[]) => write(SAVED, list.slice(0, 30));

export interface SavedLogQuery {
  id: string;
  name: string;
  visibility?: "private" | "team";
  mine?: boolean;
  canEdit?: boolean; // its owner, or an admin for one shared with the team
  payload: LogQueryPayload;
}

const KEY = "/api/saved?kind=log-query";

// Tolerant of the list's shape: items under `items` / `saved` or a bare array; anything malformed is skipped.
function parseSaved(body: unknown): SavedLogQuery[] {
  const o = body as { items?: unknown; saved?: unknown } | unknown[] | null;
  const list = Array.isArray(o) ? o : Array.isArray(o?.items) ? o.items : Array.isArray(o?.saved) ? o.saved : [];
  return (list as Partial<SavedLogQuery>[]).flatMap((x) => {
    const p = x?.payload;
    if (!x?.id || typeof x.name !== "string" || typeof p?.query !== "string") return [];
    const services = Array.isArray(p.services) ? p.services.filter((s) => typeof s === "string") : [];
    return [{ ...x, id: String(x.id), name: x.name, payload: { ...(p.env ? { env: p.env } : {}), ...(services.length ? { services } : {}), query: p.query, minutes: Number(p.minutes) || 60 } }];
  });
}

async function load(url: string): Promise<SavedLogQuery[] | null> {
  try {
    return parseSaved(await getJson(url));
  } catch (e) {
    if (e instanceof ApiError && [401, 403, 404].includes(e.status)) return null; // not available here: hidden
    throw e;
  }
}

export function useSavedQueries() {
  const { data, mutate } = useSWR<SavedLogQuery[] | null>(KEY, load, { revalidateOnFocus: false });
  return {
    list: data ?? [],
    available: Array.isArray(data),
    async save(name: string, payload: SavedLogQuery["payload"]) {
      await postJson("/api/saved", { kind: "log-query", name, payload });
      await mutate();
    },
    async remove(id: string) {
      const res = await fetch(`/api/saved/${encodeURIComponent(id)}`, { method: "DELETE", headers: { "x-console-csrf": "1" } });
      if (!res.ok && res.status !== 404) throw new Error(((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? `HTTP ${res.status}`);
      await mutate();
    },
  };
}
