"use client";
// Logs get the whole page: services are picked from a compact menu in the log toolbar. The URL is the view — ?env=,
// ?service=a,b, ?q= (the filter) and ?minutes= (the search range) — so a link, Back or a saved query shows exactly that,
// also when the page is already open. A link that names a service starts reading its logs at once; the service list only
// fills the picker. Without one the page chooses (src/lib/log-services.ts) and puts its choice in the URL.
import { AnimatePresence, motion } from "motion/react";
import { AlertTriangle, Check, ChevronDown, Layers } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import useSWR from "swr";
import type { SavedLogQuery } from "@/components/logs/log-tools";
import { LogViewer, SERVICE_COLORS } from "@/components/logs/log-viewer";
import { popover } from "@/components/motion";
import { StateDot } from "@/components/state";
import { useToast } from "@/components/toast";
import { Button, Empty, Skeleton, cx } from "@/components/ui";
import { useEnv, useEnvInfo } from "@/lib/client/env";
import { writeSearch } from "@/lib/client/url-state";
import { defaultLogServices, pagesOwnChoice, type LogService } from "@/lib/log-services";

// The services last read in each environment, in this browser.
const lastKey = (env: string) => `console.logs.services.${env}`;
function lastServices(env: string): string[] {
  try {
    return (localStorage.getItem(lastKey(env)) ?? "").split(",").filter(Boolean);
  } catch {
    return []; // storage blocked
  }
}
function rememberServices(env: string, key: string) {
  try {
    localStorage.setItem(lastKey(env), key);
  } catch {
    /* storage blocked */
  }
}

export default function LogsPage() {
  const { env } = useEnv();
  const envLabel = useEnvInfo(env)?.label ?? env;
  const params = useSearchParams();
  const toast = useToast();
  const { data: services, error, mutate, isValidating } = useSWR<LogService[]>(env ? `/api/logs/services?env=${env}` : null, { refreshInterval: 15_000 });

  const asked = (params.get("service") ?? "").split(",").filter(Boolean);
  const gone = services ? asked.filter((id) => !services.some((s) => s.id === id)) : [];
  const there = asked.filter((id) => !gone.includes(id));
  const current = there.length ? there : services ? defaultLogServices(services, lastServices(env)) : [];
  const key = current.join(",");
  const inUrl = params.has("env") && asked.join(",") === key;
  const chosen = there.length > 0;
  const goneIds = gone.join(", ");

  const byDefault = useRef(""); // "<env>/<services>" while the page shows its own choice
  useEffect(() => {
    if (!services || !key) return;
    if (goneIds) toast.push({ tone: "info", title: `No logs for ${goneIds} in ${envLabel}`, body: `Showing ${services.filter((s) => key.split(",").includes(s.id)).map((s) => s.name).join(" + ")} instead.` }, 6000);
    byDefault.current = pagesOwnChoice(byDefault.current, `${env}/${key}`, chosen);
    if (!inUrl) writeSearch({ env, service: key });
    else if (byDefault.current !== `${env}/${key}`) rememberServices(env, key);
  }, [services, env, envLabel, key, inUrl, chosen, goneIds, toast]);

  // The viewer keeps its own query field: it starts again for a filter or range that comes with a link, not for one typed
  // into it (which it reports, for the URL).
  const q = params.get("q") ?? "";
  const minutes = params.get("minutes");
  const [typed, setTyped] = useState(q);
  const [start, setStart] = useState({ q, minutes, n: 0 });
  if (start.q !== q || start.minutes !== minutes) setStart({ q, minutes, n: start.n + Number(q !== typed || minutes !== start.minutes) });
  const onQueryChange = useCallback((v: string) => {
    setTyped(v);
    writeSearch({ q: v || null });
  }, []);
  const openSaved = useCallback(({ payload: p }: SavedLogQuery) => {
    writeSearch({ ...(p.env ? { env: p.env } : {}), ...(p.services?.length ? { service: p.services.join(",") } : {}), q: p.query || null, minutes: String(p.minutes) }, { push: true });
  }, []);

  const retry = (
    <Button size="sm" onClick={() => void mutate()} disabled={isValidating}>
      {isValidating ? "Retrying…" : "Retry"}
    </Button>
  );
  return (
    // Fills the viewport under the shell header (dvh: mobile browser bars don't push it off screen). Phones go
    // edge to edge; wider screens keep a small inset.
    <div className="flex h-[calc(100dvh-3.25rem-env(safe-area-inset-top))] flex-col sm:h-[calc(100dvh-3.5rem)] md:p-2">
      {/* The viewer fills the page, so the heading is for screen readers and the document outline only. */}
      <h1 className="sr-only">Logs</h1>
      {env && current.length ? (
        <LogViewer
          key={`${env}/${key}/${start.n}`}
          env={env}
          services={current}
          initialQuery={q}
          initialMinutes={Number(minutes) || undefined}
          onQueryChange={onQueryChange}
          onOpenSaved={openSaved}
          className="max-md:rounded-none max-md:border-x-0 max-md:border-t-0"
          toolbarStart={
            <ServicePicker
              services={services ?? current.map((id) => ({ id, name: id }))}
              current={current}
              onChange={(ids) => writeSearch({ service: ids.join(",") })}
              problem={error && !services ? <p className="flex items-center justify-between gap-2 px-2 py-1.5 text-xs text-degraded">Couldn&apos;t list the other services: {(error as Error).message} {retry}</p> : undefined}
            />
          }
        />
      ) : services ? (
        <Empty title={`No services with logs in ${envLabel}`} hint="A service appears here when its container writes to CloudWatch Logs (the awslogs driver)." />
      ) : error ? (
        <Empty icon={<AlertTriangle className="size-4 text-degraded" />} title={`Couldn't list the services in ${envLabel}`} hint={<>{(error as Error).message}<span className="mt-3 block">{retry}</span></>} />
      ) : (
        <Skeleton className="h-full rounded-none md:rounded-2xl" />
      )}
    </div>
  );
}

function ServicePicker({ services, current, onChange, problem }: { services: LogService[]; current: string[]; onChange(v: string[]): void; problem?: ReactNode }) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => !wrap.current?.contains(e.target as Node) && setOpen(false);
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [open]);
  const toggle = (id: string) => {
    const next = current.includes(id) ? current.filter((x) => x !== id) : [...current, id];
    onChange(next.length ? next : [id]);
  };
  const names = current.map((id) => services.find((s) => s.id === id)?.name ?? id);
  return (
    // Takes the free space of the toolbar's first row on phones.
    <div ref={wrap} className="relative min-w-0 max-md:flex-1">
      <button onClick={() => setOpen((o) => !o)} className="press flex h-8 w-full items-center gap-2 rounded-lg border border-line bg-panel-2 px-2.5 text-[13.5px] hover:border-line-strong aria-expanded:border-line-strong md:w-auto md:max-w-[260px] pointer-coarse:h-9" aria-haspopup="listbox" aria-expanded={open}>
        {current.length > 1 ? <Layers className="size-3.5 flex-none text-fg-3" /> : <StateDot state={services.find((s) => s.id === current[0])?.state ?? "UNKNOWN"} className="!size-2" />}
        <span className="min-w-0 flex-1 truncate text-left font-medium">{current.length > 2 ? `${current.length} services merged` : names.join(" + ")}</span>
        {problem && <AlertTriangle className="size-3.5 flex-none text-degraded" aria-label="The service list didn't load" />}
        <ChevronDown className={cx("size-3.5 flex-none text-fg-3 transition-transform duration-200 ease-smooth", open && "rotate-180")} />
      </button>
      <AnimatePresence>
        {open && (
          <motion.div {...popover} className="absolute left-0 top-[calc(100%+6px)] z-40 max-h-[min(70dvh,480px)] w-[min(18rem,calc(100vw-1.25rem))] origin-top-left overflow-y-auto overscroll-contain rounded-xl border border-line bg-panel p-1.5 shadow-float" role="listbox" aria-multiselectable>
            <div className="eyebrow flex items-center justify-between px-2 pb-1.5 pt-0.5">
              <span>services · pick several to merge</span>
              <button className="normal-case tracking-normal text-accent hover:underline pointer-coarse:-my-1.5 pointer-coarse:py-1.5" onClick={() => onChange(current.length === services.length ? [services[0].id] : services.map((s) => s.id))}>
                {current.length === services.length ? "one" : "all"}
              </button>
            </div>
            {problem}
            {services.map((s) => {
              const on = current.includes(s.id);
              const idx = current.indexOf(s.id);
              return (
                <div key={s.id} className="group flex items-center gap-1">
                  <button role="option" aria-selected={on} onClick={() => toggle(s.id)} className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-[14px] transition-colors duration-150 hover:bg-panel-3 pointer-coarse:py-2.5">
                    <span className="grid size-4 flex-none place-items-center rounded border border-line transition-[background-color,border-color] duration-200" style={on ? { background: SERVICE_COLORS[idx % SERVICE_COLORS.length], borderColor: "transparent" } : undefined}>
                      {on && <Check className="size-3 text-panel" />}
                    </span>
                    <StateDot state={s.state ?? "UNKNOWN"} className="!size-1.5" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium">{s.name}</span>
                      <span className="block truncate font-mono text-[11px] text-fg-3">{s.id}</span>
                    </span>
                  </button>
                  {/* Hover reveals it with a mouse; touch screens always show it. */}
                  <button onClick={() => { onChange([s.id]); setOpen(false); }} className="rounded-md px-1.5 py-1 text-[11.5px] text-fg-3 opacity-0 transition-opacity duration-150 hover:bg-panel-3 hover:text-fg focus-visible:opacity-100 group-hover:opacity-100 pointer-coarse:px-2.5 pointer-coarse:py-2.5 pointer-coarse:opacity-100">
                    only
                  </button>
                </div>
              );
            })}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
