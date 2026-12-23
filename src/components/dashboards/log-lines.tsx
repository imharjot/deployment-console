"use client";
// The newest lines a log filter matches, for the log widget and the blocks of the incident view: one reader and one list,
// so both speak the Logs page's language and link to exactly what they read.
import { useCallback, useState } from "react";
import useSWR from "swr";
import { useZone } from "@/lib/client/clock-zone";
import { clock, lineDay, needsDay, stampBoth } from "@/lib/client/format";
import { readLogs } from "@/lib/client/logs";
import { logReadAt, logRefreshMs } from "@/lib/dashboards";
import { prettyLine } from "@/lib/logpretty";
import type { LogPage, LogWindow } from "@/lib/types";

export interface LogAsk {
  env: string;
  services?: readonly string[]; // all of them when none is named
  query: string;
}

const lengthOf = (w: LogWindow) => w.to - w.from;

// `windowAt` gives the window when the lines are read; `id` names it, for the cache. Every read is billed for the whole
// window, so the longer that is, the less often it is read again. `past`: a window whose lines don't change any more.
export function useLogLines(ask: LogAsk | undefined, id: string, windowAt: (now: number) => LogWindow, past = false) {
  const services = ask?.services?.length ? ask.services.join(",") : "all";
  const [openedAt] = useState(() => Date.now());
  const opened = lengthOf(windowAt(openedAt));
  // The same function at every render: SWR starts its timer again when it gets another one, and would never read again.
  const pace = useCallback((d?: { page: LogPage }) => logRefreshMs(d ? lengthOf(d.page.window) : opened), [opened]);
  return useSWR(
    ask ? (["dash-logs", ask.env, services, ask.query, id] as const) : null,
    async ([, env, s, q]) => {
      const w = windowAt(logReadAt(Date.now()));
      return { page: await readLogs<LogPage>("range", { env, services: s, q, limit: "50", from: String(w.from), to: String(w.to) }), at: Date.now() };
    },
    { refreshInterval: past ? 0 : pace, revalidateOnFocus: false },
  );
}

// How many lines match: CloudWatch's own count, else what the page holds ("50+" when there is more).
export const matchText = (p: LogPage) => {
  const n = p.matched ?? p.lines.length;
  return `${n.toLocaleString("en-US")}${p.older && p.matched === undefined ? "+" : ""} ${n === 1 ? "match" : "matches"}`;
};

// What of the window isn't in the page: services that couldn't be read, or weren't read to the end.
export const missingFrom = (p: LogPage): string[] => [
  ...p.problems.map((x) => `${x.service}: ${x.message}`),
  ...(p.searching?.length ? [`not read to the end: ${p.searching.map((s) => s.service).join(", ")}`] : []),
];

export function LogLines({ page, max }: { page: LogPage; max: number }) {
  const zone = useZone();
  const lines = page.lines.slice(-max);
  const day = lines.length > 0 && needsDay(lines[0][0], lines[lines.length - 1][0], undefined, zone);
  return (
    <ol className="min-w-0 space-y-1 font-mono text-[12px] leading-snug">
      {lines.reverse().map(([ts, , raw], i) => {
        const text = prettyLine(raw);
        return (
          <li key={`${ts}-${i}`} className="flex min-w-0 gap-2">
            <time className="flex-none text-fg-3" dateTime={new Date(ts).toISOString()} title={stampBoth(ts)}>{day && `${lineDay(ts, zone)} `}{clock(ts, zone).slice(0, 8)}</time>
            <span className="min-w-0 truncate text-fg-2" title={text.slice(0, 2_000)}>{text.slice(0, 500)}</span>
          </li>
        );
      })}
    </ol>
  );
}
