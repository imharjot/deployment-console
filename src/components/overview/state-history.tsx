"use client";
import { useState } from "react";
import useSWR from "swr";
import type { StateHistoryView } from "@/lib/history";
import { trackedJson } from "@/lib/client/env";
import type { ResourceView } from "@/lib/types";
import { Loaded } from "../loaded";
import { STATE, StateDot, UptimeBars } from "../state";
import { Button, Segmented, TimeAgo } from "../ui";

const RANGES = [{ value: "24", label: "24 h" }, { value: "168", label: "7 d" }, { value: "336", label: "14 d" }];

// What a resource's state was over the last days, folded away until someone asks: the uptime bars only reach back two
// hours. Only watched time counts, and a change the console didn't see happen says so.
export function StateHistory({ r }: { r: ResourceView }) {
  const [open, setOpen] = useState(false);
  const [hours, setHours] = useState("24");
  const url = open ? `/api/overview/history?env=${r.env}&key=${encodeURIComponent(r.key)}&hours=${hours}` : null;
  const swr = useSWR<StateHistoryView>(url, trackedJson, { refreshInterval: 60_000 });
  return (
    <div className="mt-1.5 max-w-md space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="ghost" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Hide state changes" : "State changes"}</Button>
        {open && <Segmented id={`history-${r.key}`} size="sm" value={hours} onChange={setHours} options={RANGES} />}
      </div>
      {open && (
        <Loaded swr={swr} url={url ?? undefined} source="state history" empty={null} isEmpty={() => false}>
          {(h) => (
            <div className="space-y-2">
              <UptimeBars u={h} />
              <ul className="max-h-44 space-y-1 overflow-y-auto text-xs text-fg-2">
                {h.changes.map((c) => (
                  <li key={c.at} className="flex items-center gap-2">
                    <StateDot state={c.state} />
                    <span>{STATE[c.state].label}{c.exact ? "" : ", already so when the console looked"}</span>
                    <TimeAgo at={c.at} className="ml-auto text-fg-3" />
                  </li>
                ))}
                {!h.changes.length && <li className="text-fg-3">No change in this time.</li>}
              </ul>
            </div>
          )}
        </Loaded>
      )}
    </div>
  );
}
