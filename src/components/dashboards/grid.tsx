"use client";
// The dashboard grid: 12 columns from `md`, one column on phones in the same order. Each widget spans its width and
// 1–3 rows of 148 px; one with nothing to show is a line. Below `xl` narrow widgets take half the row so nothing gets squeezed. In edit mode every
// widget carries a toolbar: move up / down, size, configure, remove.
import { ChevronDown, ChevronUp, SlidersHorizontal, Trash2 } from "lucide-react";
import type { ReactNode } from "react";
import { IconButton, cx } from "@/components/ui";
import { WIDGETS, type Height, type Widget, type Width } from "@/lib/dashboards";
import { useRegionNow } from "./data";
import { FrameCtx, WidgetBoundary } from "./frame";
import { WIDGET_VIEWS } from "./widgets";
import { Select } from "@/components/select";
import type { TimeRange } from "@/lib/timerange";

// Literal class names (Tailwind only generates what it can read in the source).
const COLS: Record<Width, string> = {
  3: "md:col-span-6 xl:col-span-3",
  4: "md:col-span-6 xl:col-span-4",
  6: "md:col-span-6",
  8: "md:col-span-12 xl:col-span-8",
  12: "md:col-span-12",
};
// The grid's own rows are 4 px, so a widget with nothing to show (data-line, src/components/dashboards/frame.tsx) can be a
// line of 44 px and what follows moves up. A row of a board is 41 of them: 148 px, and the 16 px gap as the cell's padding.
const ROWS: Record<Height, string> = { 1: "row-span-41", 2: "row-span-82", 3: "row-span-123" };
const CELL = "min-h-0 min-w-0 pb-4 has-[[data-line]]:row-span-15";

export interface EditHandlers {
  move(id: string, by: -1 | 1): void;
  resize(id: string, w: Width, h: Height): void;
  configure(id: string): void;
  remove(id: string): void;
}

function Toolbar({ w, first, last, on }: { w: Widget; first: boolean; last: boolean; on: EditHandlers }) {
  const spec = WIDGETS[w.type];
  const sizes = spec.widths.flatMap((x) => spec.heights.map((y) => `${x}x${y}`));
  return (
    <div className="flex flex-none items-center gap-0.5 border-b border-line bg-panel-2 px-1.5 py-1">
      <IconButton label="Move up" disabled={first} onClick={() => on.move(w.id, -1)}>
        <ChevronUp className="size-4" />
      </IconButton>
      <IconButton label="Move down" disabled={last} onClick={() => on.move(w.id, 1)}>
        <ChevronDown className="size-4" />
      </IconButton>
      <Select
        aria-label="Size (columns × rows)"
        title="Size: columns of 12 × rows"
        value={`${w.w}x${w.h}`}
        onChange={(v) => {
          const [x, y] = v.split("x").map(Number);
          on.resize(w.id, x as Width, y as Height);
        }}
        base="h-8 w-auto rounded-md border border-line bg-panel px-1.5 text-[12.5px] text-fg-2 outline-none hover:border-line-strong focus-visible:border-accent pointer-coarse:h-10"
        mono
        options={sizes.map((s) => ({ value: s, label: s.replace("x", " × ") }))}
      />
      <span className="ml-auto flex items-center gap-0.5">
        <IconButton label="Configure" onClick={() => on.configure(w.id)}>
          <SlidersHorizontal className="size-3.5" />
        </IconButton>
        <IconButton label="Remove" onClick={() => on.remove(w.id)}>
          <Trash2 className="size-3.5" />
        </IconButton>
      </span>
    </div>
  );
}

export function DashboardGrid({ widgets, edit, empty, range }: { widgets: Widget[]; edit?: EditHandlers; empty?: ReactNode; range?: TimeRange }) {
  const region = useRegionNow();
  if (!widgets.length) return <>{empty}</>;
  return (
    <div className="-mb-4 grid auto-rows-[4px] grid-cols-1 gap-x-4 md:grid-cols-12">
      {widgets.map((w, i) => {
        const v = WIDGET_VIEWS[w.type];
        return (
          <div key={w.id} className={cx(CELL, COLS[w.w], ROWS[w.h])}>
            <FrameCtx.Provider value={{ widget: w, region, range, toolbar: edit ? <Toolbar w={w} first={i === 0} last={i === widgets.length - 1} on={edit} /> : undefined }}>
              <WidgetBoundary icon={v.icon}>
                <v.View />
              </WidgetBoundary>
            </FrameCtx.Provider>
          </div>
        );
      })}
    </div>
  );
}
