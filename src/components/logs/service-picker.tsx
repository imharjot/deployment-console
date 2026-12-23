"use client";
// Which services (or which of a service's containers) the lines come from. Several are merged by time; a log group opened
// from the map stands in their place until services are chosen again.
import { AlertTriangle, Check, ChevronDown, Layers } from "lucide-react";
import { useCallback, useState, type ReactNode } from "react";
import type { LogService } from "@/lib/log-services";
import { StateDot } from "../state";
import { Tip, cx } from "../ui";
import { Popup } from "./popup";

// Merged services are told apart by the design system's categorical colours, in the order they are listed.
const COLORS = Array.from({ length: 7 }, (_, i) => `var(--series-${i + 1})`);
export const colorOf = (ids: readonly string[], id: string) => COLORS[Math.max(0, ids.indexOf(id)) % COLORS.length];

const ALL = "all";
// The services a choice stands for, without their containers.
export function chosenServices(chosen: readonly string[], services: readonly LogService[]): string[] {
  if (chosen.includes(ALL)) return services.map((s) => s.id);
  return [...new Set(chosen.map((c) => c.split("/")[0]))];
}

export function ServicePicker({ services, chosen, onChange, group, errors, problem }: {
  services: LogService[]; chosen: string[]; onChange(ids: string[]): void;
  group?: string; // the name of the log group shown instead
  errors: ReadonlyMap<string, number>; // error lines among the ones loaded, by service
  problem?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const all = chosen.includes(ALL) || (services.length > 1 && services.every((s) => chosen.includes(s.id)));
  const nameOf = (id: string) => {
    const [service, container] = id.split("/");
    return [services.find((s) => s.id === service)?.name ?? service, container].filter(Boolean).join(" / ");
  };
  const toggle = (id: string) => {
    const now = all ? services.map((s) => s.id) : chosen;
    // A service and one of its containers are never chosen together: the service already has the container's lines.
    const rest = now.filter((x) => x !== id && !x.startsWith(`${id}/`) && x !== id.split("/")[0]);
    const next = now.includes(id) ? rest : [...rest, id];
    onChange(next.length ? next : [id]);
  };
  const label = group ?? (all && services.length > 1 ? "All services" : chosen.length > 2 ? `${chosen.length} services` : chosen.map(nameOf).join(" + "));
  return (
    <Popup
      open={open}
      onClose={close}
      label="Services"
      className="min-w-0 max-md:flex-1"
      panelClassName="left-0 w-[min(20rem,calc(100vw-1.25rem))] origin-top-left p-1.5"
      trigger={
        <button onClick={() => setOpen((o) => !o)} title={label} aria-expanded={open} aria-haspopup="true" aria-label={`Services: ${label}`} className="press flex h-9 w-full items-center gap-2 rounded-lg border border-line bg-panel px-3 text-[14px] shadow-card hover:border-line-strong aria-expanded:border-line-strong md:w-auto md:max-w-[260px] pointer-coarse:h-10">
          {group || chosen.length > 1 || all ? <Layers className="size-3.5 flex-none text-fg-3" /> : <StateDot state={services.find((s) => s.id === chosen[0]?.split("/")[0])?.state ?? "UNKNOWN"} className="!size-2" />}
          <span className="min-w-0 flex-1 truncate text-left font-medium">{label}</span>
          {problem && <AlertTriangle className="size-3.5 flex-none text-degraded" aria-label="The service list didn't load" />}
          <ChevronDown className={cx("size-4 flex-none text-fg-3 transition-transform duration-200", open && "rotate-180")} />
        </button>
      }
    >
      {problem}
      {services.length > 1 && <Option on={all && !group} label="All services" onToggle={() => onChange(all && !group ? [services[0].id] : [ALL])} className="mb-1 border-b border-line pb-1" />}
      {services.map((s) => {
        const on = !group && (all || chosen.includes(s.id)), n = on ? errors.get(s.id) : undefined;
        return (
          <div key={s.id}>
            <Option
              on={on}
              label={s.name}
              id={s.id}
              color={colorOf(services.map((x) => x.id), s.id)}
              onToggle={() => toggle(s.id)}
              onOnly={() => (onChange([s.id]), close())}
              start={<StateDot state={s.state ?? "UNKNOWN"} className="!size-1.5" />}
              end={!!n && <span className="flex-none text-[12px] tabular-nums text-down" title="Error lines among the ones loaded">{n.toLocaleString()} errors</span>}
            />
            {s.containers?.map((c) => (
              c.why ? (
                <Tip key={c.name} text={c.why} className="w-full"><span className="block truncate py-1 pl-9 pr-2 text-[13px] text-fg-3 line-through">{c.name}</span></Tip>
              ) : (
                <Option key={c.name} on={!group && chosen.includes(`${s.id}/${c.name}`)} label={c.name} nested onToggle={() => toggle(`${s.id}/${c.name}`)} onOnly={() => (onChange([`${s.id}/${c.name}`]), close())} />
              )
            ))}
          </div>
        );
      })}
    </Popup>
  );
}

function Option({ on, label, id, color = "var(--accent)", nested, start, end, onToggle, onOnly, className }: {
  on: boolean; label: string; id?: string; color?: string; nested?: boolean; start?: ReactNode; end?: ReactNode; onToggle(): void; onOnly?(): void; className?: string;
}) {
  return (
    <div className={cx("group flex items-center gap-1", className)}>
      <button role="checkbox" aria-checked={on} onClick={onToggle} className={cx("flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2 text-left text-[14px] hover:bg-panel-3 pointer-coarse:py-2.5", nested ? "py-1 pl-9 text-[13px]" : "py-1.5")}>
        <span className="grid size-4 flex-none place-items-center rounded border border-line-strong" style={on ? { background: color, borderColor: "transparent" } : undefined}>
          {on && <Check className="size-3 text-panel" strokeWidth={3} />}
        </span>
        {start}
        <span className="min-w-0 flex-1 truncate" title={id}>{label}</span>
        {end}
      </button>
      {onOnly && (
        <button onClick={onOnly} aria-label={`Only ${label}`} className="rounded-md px-1.5 py-1 text-[12px] text-fg-3 opacity-0 hover:bg-panel-3 hover:text-fg focus-visible:opacity-100 group-hover:opacity-100 pointer-coarse:px-2.5 pointer-coarse:py-2.5 pointer-coarse:opacity-100">
          only
        </button>
      )}
    </div>
  );
}
