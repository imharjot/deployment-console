"use client";
// Logs get the whole page, and the URL is the view: ?env= and ?service=a,b (or ?group=, a log group of the inventory), the
// filter ?q=, ?level=, a time range (?range=6h or ?from=&to=; none = Live), the open ?line= and ?insights=, an advanced query.
// A link that names a service starts reading its logs at once, whatever the service list says; the list fills the picker. Without one the page
// chooses (src/lib/log-services.ts) and puts its choice in the URL.
import { AlertTriangle } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { useEffect, useMemo, useRef } from "react";
import useSWR from "swr";
import { LogViewer } from "@/components/logs/log-viewer";
import type { SavedLogQuery } from "@/components/logs/saved-queries";
import { readView, savedPatch, viewPatch, type LogScope, type LogView } from "@/components/logs/view";
import { useToast } from "@/components/toast";
import { Button, Empty, Skeleton } from "@/components/ui";
import { useEnv, useEnvInfo } from "@/lib/client/env";
import { writeSearch, type UrlWrite } from "@/lib/client/url-state";
import { pagesOwnChoice, shownServices, type LogService } from "@/lib/log-services";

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

// Opening a line adds a step to the history, and closing it takes that step back: reading ten lines doesn't put ten dead steps
// between the reader and the page before. The step is marked, and any other change of the view while the line is open drops
// the mark, because going back would undo that change too.
const lineStep = () => (window.history.state as { logLine?: boolean } | null)?.logLine === true;
function onView(change: Partial<LogView>, o?: UrlWrite) {
  const only = Object.keys(change).join() === "line";
  if (only && !change.line && lineStep()) return window.history.back();
  writeSearch(viewPatch(change), only && change.line && (o?.push || lineStep()) ? { ...o, state: { logLine: true } } : o);
}
const onServices = (ids: string[]) => writeSearch({ service: ids.join(","), group: null, line: null });
const openSaved = ({ payload }: SavedLogQuery) => writeSearch(savedPatch(payload), { push: true });

export default function LogsPage() {
  const { env } = useEnv();
  const envLabel = useEnvInfo(env)?.label ?? env;
  const params = useSearchParams();
  const toast = useToast();
  const { data: services, error, mutate, isValidating } = useSWR<LogService[]>(env ? `/api/logs/services?env=${env}` : null, { refreshInterval: 15_000 });

  const group = params.get("group");
  const asked = (params.get("service") ?? "").split(",").filter(Boolean);
  const { ids, gone, chosen } = shownServices(services, asked, () => lastServices(env));
  const key = ids.join(",");
  const inUrl = params.has("env") && asked.join(",") === key;
  const goneIds = gone.join(", ");

  const byDefault = useRef(""); // "<env>/<services>" while the page shows its own choice
  useEffect(() => {
    if (group || !services || !key) return;
    if (goneIds) toast.push({ tone: "info", title: `No logs for ${goneIds} in ${envLabel}`, body: `Showing ${key} instead.` }, 6000);
    byDefault.current = pagesOwnChoice(byDefault.current, `${env}/${key}`, chosen);
    if (!inUrl) writeSearch({ env, service: key });
    else if (byDefault.current !== `${env}/${key}`) rememberServices(env, key);
  }, [group, services, env, envLabel, key, inUrl, chosen, goneIds, toast]);

  const search = params.toString();
  const view = useMemo(() => readView(new URLSearchParams(search)), [search]);
  const scope = useMemo((): LogScope | null => (group ? { group, ...(env ? { env } : {}) } : env && key ? { env, services: key.split(",") } : null), [group, env, key]);
  const fallback = useMemo(() => [...new Set(key.split(",").map((id) => id.split("/")[0]))].filter((id) => id && id !== "all").map((id) => ({ id, name: id })), [key]);

  const retry = (
    <Button size="sm" onClick={() => void mutate()} disabled={isValidating}>
      {isValidating ? "Retrying…" : "Retry"}
    </Button>
  );
  return (
    // Fills the viewport under the shell header (dvh: mobile browser bars don't push it off screen). Phones go edge to
    // edge; wider screens keep a small inset.
    <div className="flex h-[calc(100dvh-3.25rem-env(safe-area-inset-top))] flex-col sm:h-[calc(100dvh-3.5rem)] md:p-2">
      {/* The view fills the page, so the heading is for screen readers and the document outline only. */}
      <h1 className="sr-only">Logs</h1>
      {scope ? (
        <LogViewer
          scope={scope}
          services={services?.length ? services : fallback}
          view={view}
          onView={onView}
          onServices={onServices}
          onOpenSaved={openSaved}
          listProblem={error && !services ? <p className="flex items-center justify-between gap-2 px-2 py-1.5 text-[13px] text-degraded">Couldn&apos;t list the other services: {(error as Error).message} {retry}</p> : undefined}
          className="max-md:rounded-none max-md:border-x-0 max-md:border-t-0"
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
