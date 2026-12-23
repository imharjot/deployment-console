"use client";
// The most common levels, services, statuses, methods and paths among the lines loaded, each a click away from being the
// filter. A click adds the term that selects exactly the lines counted.
import { Minus, X } from "lucide-react";
import { useMemo } from "react";
import { FACET_FIELDS, facetTerm, facetValue } from "@/lib/logquery";
import { LEVELS, type LogStore } from "@/lib/logstore";
import { IconButton, cx } from "../ui";
import { useThrottled } from "./use-media";

const SAMPLE = 30_000;
interface Count {
  value: string;
  count: number;
}

export function Facets({ store, version, onAdd, onClose, className }: { store: LogStore; version: number; onAdd(term: string): void; onClose(): void; className?: string }) {
  const tick = useThrottled(version, 900);
  const groups = useMemo((): [string, Count[]][] => {
    void tick;
    const levels = store.levelCounts();
    const services = new Map<string, number>();
    for (const { name, count } of store.streamCounts()) {
      const service = store.services[store.streams.indexOf(name)];
      if (service) services.set(service, (services.get(service) ?? 0) + count);
    }
    return [
      ["level", [6, 5, 4, 3, 2, 1].filter((l) => levels[l]).map((l) => ({ value: LEVELS[l], count: levels[l] }))],
      ["service", services.size > 1 ? [...services].map(([value, count]) => ({ value, count })).sort((a, b) => b.count - a.count) : []],
      ...FACET_FIELDS.map((f): [string, Count[]] => [f, store.facets((m) => facetValue(m, f), SAMPLE, 8)]),
    ];
  }, [store, tick]);
  return (
    <div className={cx("w-60 flex-none space-y-4 overflow-y-auto overscroll-contain border-r border-line bg-panel p-3 text-[13px]", className)}>
      <div className="-mb-2 flex items-center justify-between">
        <span className="font-medium">Common values</span>
        <IconButton label="Close" onClick={onClose} className="!size-7"><X className="size-3.5" /></IconButton>
      </div>
      {groups.map(([f, rows]) => {
        if (!rows.length) return null;
        const max = Math.max(...rows.map((r) => r.count));
        return (
          <div key={f}>
            <div className="eyebrow mb-1 px-1.5">{f}</div>
            {rows.map((r) => {
              const term = facetTerm(f, r.value);
              return (
                <div key={r.value} className="group flex items-center gap-0.5">
                  <button title={`Only ${f} ${r.value}`} onClick={() => onAdd(term)} className="relative flex min-w-0 flex-1 items-center justify-between gap-2 rounded px-1.5 py-0.5 text-left hover:bg-panel-3 pointer-coarse:py-2">
                    <span className="absolute inset-y-0 left-0 rounded bg-fg-3/10" style={{ width: `${(r.count / max) * 100}%` }} />
                    <span className="relative truncate font-mono text-[12.5px] text-fg-2">{r.value}</span>
                    <span className="relative flex-none tabular-nums text-fg-3">{r.count.toLocaleString()}</span>
                  </button>
                  <button onClick={() => onAdd(`-${term}`)} aria-label={`Leave out ${f} ${r.value}`} title="Leave these out" className="grid size-6 flex-none place-items-center rounded text-fg-3 opacity-0 hover:bg-panel-3 hover:text-fg focus-visible:opacity-100 group-hover:opacity-100 pointer-coarse:size-9 pointer-coarse:opacity-100">
                    <Minus className="size-3" />
                  </button>
                </div>
              );
            })}
          </div>
        );
      })}
      <p className="px-1.5 text-[12px] leading-relaxed text-fg-3">Counted among the lines loaded{store.visibleCount > SAMPLE ? ` (the newest ${SAMPLE.toLocaleString()})` : ""}.</p>
    </div>
  );
}
