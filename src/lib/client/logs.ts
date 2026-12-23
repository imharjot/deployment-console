"use client";
// Asks for a time range's lines or counts until CloudWatch has them. A query can take longer than a request should, so the
// server answers `pending` and is asked again, with the window it fixed, for the same query.
import { getJson } from "./api";
import type { LogHistogram, LogPage, LogPending } from "@/lib/types";

// `params` as the routes take them: env and services, or group; q, level; range, or from and to; limit, or cursor. Aborting
// `signal` is how a query is cancelled.
export async function readLogs<T extends LogPage | LogHistogram>(
  route: "range" | "older" | "histogram", params: Record<string, string>, o: { signal?: AbortSignal; onPending?: (p: LogPending) => void } = {},
): Promise<T> {
  const p = new URLSearchParams(params);
  for (;;) {
    const r = await getJson<T>(`/api/logs/${route}?${p}`, o.signal);
    if (!r.pending) return r;
    o.onPending?.(r.pending);
    if (p.has("cursor")) continue; // it holds the window
    for (const k of ["range", "minutes"]) p.delete(k);
    p.set("from", String(r.window.from));
    p.set("to", String(r.window.to));
  }
}
