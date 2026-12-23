// What every log route reads from its URL: the services of an environment (?env=&services=a,b | all, a/container for one
// container) or a log group by its inventory key (?group=), the filter (?q=, ?level=warn) and the time range.
import type { NextRequest } from "next/server";
import { lineFilter } from "@/lib/log-range";
import { askedRange } from "@/lib/server/asked-range";
import { envOf } from "@/lib/server/http";
import { clampLimit, groupScope, servicesScope, type LogScope } from "@/lib/server/logs";
import { last, resolveRange } from "@/lib/timerange";
import type { LogWindow } from "@/lib/types";

type Params = NextRequest["nextUrl"]["searchParams"];

export function scopeOf(q: Params): Promise<LogScope> {
  const group = q.get("group");
  if (group) return groupScope(group);
  return servicesScope(envOf(q.get("env")), q.get("services") ?? q.get("service"));
}

export const filterOf = (q: Params) => lineFilter(q.get("q"), q.get("level"));
export const limitOf = (q: Params, fallback?: number) => clampLimit(Number(q.get("limit")), fallback);

// ?from=&to= (ISO or ms), ?range=6h or ?minutes=; the last hour when there is none.
export function windowOf(q: Params): LogWindow {
  const { start, end } = askedRange(q) ?? resolveRange(last(60));
  return { from: start, to: end };
}
