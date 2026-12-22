"use client";
import Link from "next/link";
import dynamic from "next/dynamic";
import { AnimatePresence, LayoutGroup, motion } from "motion/react";
import { useSearchParams } from "next/navigation";
import { AlertTriangle, Cloud, FlaskConical, LayoutDashboard, Network, Plus, RefreshCw, Server, Table2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import useSWR from "swr";
import { ApiError } from "@/lib/client/api";
import { loadedAt, overviewKey, useEnv, useEnvInfo, useEnvList, useOverview } from "@/lib/client/env";
import { clientFreshness, effectiveOverview, keptFreshness } from "@/lib/client/format";
import { openResource, useOpenResource } from "@/lib/client/open-resource";
import { useRegions } from "@/lib/client/region";
import { useSyncNow } from "@/lib/client/sync";
import { serviceOf, type InventoryView } from "@/lib/inventory/types";
import { savedView, type OverviewView } from "@/lib/overview-table";
import type { State } from "@/lib/types";
import { PAGE_TITLE } from "@/app/_components/page-frame";
import { FreshnessBanner } from "../freshness-banner";
import { AnimatedNumber, spring, swap } from "../motion";
import { ResourcePanel } from "../panel/resource-panel";
import { STATE, StateDot, stateStyle } from "../state";
import { useToast } from "../toast";
import { Button, RegionBadge, Segmented, Skeleton, TimeAgo, cx, useClockAt } from "../ui";
import { IssuesStrip } from "./issues-strip";
import { OverviewTables, TablesSkeleton } from "./tables";
import { Topology } from "./topology";

// Create & scale is loaded when the overview first needs it, not with the page (F53).
const NewResourceMenu = dynamic(() => import("../panel/provision").then((m) => m.NewResourceMenu), {
  ssr: false,
  loading: () => (
    <Button size="sm" disabled>
      <Plus className="size-3.5" /> New
    </Button>
  ),
});

const ORDER: State[] = ["DOWN", "DEGRADED", "UNKNOWN", "DEPLOYING", "BOX_STOPPED", "STOPPED", "UP"];

// The view this browser used last; the services table until someone picks the map.
function useViewPref() {
  const [v, setV] = useState<OverviewView>("table");
  useEffect(() => {
    let saved: string | null = null;
    try {
      saved = localStorage.getItem("console.view");
    } catch {
      /* storage blocked */
    }
    // eslint-disable-next-line react-hooks/set-state-in-effect -- browser-only preference, read after hydration
    setV(savedView(saved));
  }, []);
  const set = useCallback((x: OverviewView) => {
    setV(x);
    try {
      localStorage.setItem("console.view", x);
    } catch {
      /* storage blocked */
    }
  }, []);
  return [v, set] as const;
}

// The list of environments was never read, and it isn't the console that says why: it is restarting, or the network is
// down. The shared retry asks again every few seconds.
function NoAnswer({ error }: { error: string }) {
  return (
    <div className="mx-auto grid min-h-[70vh] w-full max-w-[640px] place-items-center px-6">
      <div role="status" className="w-full rounded-3xl border border-line bg-panel p-6 shadow-card sm:p-8">
        <Server className="mb-5 size-5 text-fg-3" strokeWidth={1.5} />
        <h1 className={PAGE_TITLE}>The console didn&apos;t answer</h1>
        <p className="mt-1.5 text-[14px] text-fg-2">It may be restarting, or your network is down. This page tries again every few seconds.</p>
        <p className="mt-1.5 text-[13px] text-fg-3 [overflow-wrap:anywhere]">{error}</p>
      </div>
    </div>
  );
}

// First run against an account with no ECS clusters (or no access yet): explain what to do instead of spinning.
function NoEnvironments({ error }: { error?: string }) {
  return (
    <div className="mx-auto grid min-h-[70vh] w-full max-w-[640px] place-items-center px-6">
      <div className="w-full rounded-3xl border border-line bg-panel p-6 shadow-card sm:p-8">
        <Server className="mb-5 size-5 text-fg-3" strokeWidth={1.5} />
        <h1 className={PAGE_TITLE}>{error ? "Can't reach AWS" : "No environments found yet"}</h1>
        <p className="mt-1.5 text-[14px] text-fg-3">
          {error ?? "The console turns every ECS cluster in the configured account and region into an environment — none were found."}
        </p>
        <ol className="mt-4 list-decimal space-y-1.5 pl-5 text-[14px] text-fg-2">
          <li>Set <code className="rounded bg-panel-3 px-1">CONSOLE_SOURCE=aws</code> and <code className="rounded bg-panel-3 px-1">AWS_REGION</code> to the region your clusters run in.</li>
          <li>Give the console&apos;s role the read policy in <code className="rounded bg-panel-3 px-1">infra/iam-policy-readonly.json</code> (or the full one for actions).</li>
          <li>Optional: tag clusters <code className="rounded bg-panel-3 px-1">console:env</code> / <code className="rounded bg-panel-3 px-1">console:branch</code> and services <code className="rounded bg-panel-3 px-1">console:repo</code>.</li>
        </ol>
        <div className="mt-5 flex flex-wrap gap-2">
          <Link href="/docs/connect-aws" className="press rounded-lg bg-primary px-3.5 py-2 text-[14px] font-medium text-primary-fg hover:bg-primary-hover">Connect AWS</Link>
          <Link href="/settings/environments" className="press rounded-lg border border-line px-3.5 py-2 text-[14px] font-medium text-fg-2 hover:border-line-strong hover:text-fg">See what was scanned</Link>
        </div>
      </div>
    </div>
  );
}

// An account with no ECS clusters but other resources (a Lambda-only account): point at the views that cover it
// instead of saying nothing was found.
function MapOnly({ count, services }: { count: number; services: string[] }) {
  const link = "press inline-flex items-center gap-1.5 rounded-lg border border-line px-3.5 py-2 text-[14px] font-medium text-fg-2 hover:border-line-strong hover:text-fg";
  return (
    <div className="mx-auto grid min-h-[70vh] w-full max-w-[640px] place-items-center px-6">
      <div className="w-full rounded-3xl border border-line bg-panel p-6 shadow-card sm:p-8">
        <Cloud className="mb-5 size-5 text-fg-3" strokeWidth={1.5} />
        <h1 className={PAGE_TITLE}>No ECS environments here</h1>
        <p className="mt-1.5 text-[14px] leading-relaxed text-fg-2">
          The console found {count.toLocaleString("en-US")} resource{count === 1 ? "" : "s"} in this account{services.length ? ` (${services.slice(0, 4).join(", ")}${services.length > 4 ? ", …" : ""})` : ""}, but no ECS cluster to turn into an environment. Everything is on the cloud map and in the resources table.
        </p>
        <div className="mt-5 flex flex-wrap gap-2">
          <Link href="/map" className="press inline-flex items-center gap-1.5 rounded-lg bg-primary px-3.5 py-2 text-[14px] font-medium text-primary-fg hover:bg-primary-hover"><Network className="size-3.5" /> Open the cloud map</Link>
          <Link href="/resources" className={link}><Table2 className="size-3.5" /> All resources</Link>
          <Link href="/dashboards" className={link}><LayoutDashboard className="size-3.5" /> Dashboards</Link>
        </div>
        <p className="mt-4 text-xs text-fg-3">Running services on ECS? <Link href="/settings/environments" className="text-accent hover:underline">See what was scanned</Link>.</p>
      </div>
    </div>
  );
}

// No environment: is anything else in the account? (REVIEW "Coverage": a Lambda-only account.)
function NoEnvs({ error }: { error?: string }) {
  const inv = useSWR<InventoryView>(error ? null : "/api/inventory", { revalidateOnFocus: false, shouldRetryOnError: false });
  const shown = Array.isArray(inv.data?.resources) ? inv.data.resources.filter((r) => !r.hidden && r.kind !== "external") : [];
  if (!error && !inv.data && !inv.error) {
    return (
      <div className="mx-auto w-full max-w-[1400px] space-y-6 px-4 pb-10 pt-5 sm:px-6 sm:pt-8">
        <Skeleton className="h-11 w-56" />
        <TablesSkeleton />
      </div>
    );
  }
  if (!error && shown.length) return <MapOnly count={shown.length} services={[...new Set(shown.map(serviceOf))].filter(Boolean)} />;
  return <NoEnvironments error={error} />;
}

export function Overview() {
  const { env } = useEnv();
  const envInfo = useEnvInfo(env);
  const envList = useEnvList();
  // Only without a list: one failed refresh must not take the page away, with the panel and what is typed in it.
  if (!envList.data && envList.error) {
    const { message } = envList.error as Error;
    return envList.error instanceof ApiError && envList.error.answered ? <NoEnvs error={message} /> : <NoAnswer error={message} />;
  }
  if (envList.data && !envList.data.length) return <NoEnvs />;
  return <EnvOverviewPage env={env} label={envInfo?.label} region={envInfo?.region} />;
}

function EnvOverviewPage({ env, label, region }: { env: string; label?: string; region?: string }) {
  const { data: raw, error, isLoading, mutate, isValidating } = useOverview(env);
  const { sync, syncing } = useSyncNow();
  // R21: stale data shows UNKNOWN, never the last good state. One re-render when the data turns stale, not a clock.
  const received = loadedAt(overviewKey(env));
  const now = useClockAt((n) => (raw ? effectiveOverview(raw, n, received).next : undefined));
  // Memoised: a stale view is a new object, and the memoised cards and the topology must not redraw on every render.
  const data = useMemo(() => (raw ? effectiveOverview(raw, now, received).o : undefined), [raw, now, received]);
  const fresh = keptFreshness({ data: raw, error, base: clientFreshness(raw?.freshness, received), loadedAt: received, source: "overview", staleAfterMs: 30_000 });
  const multi = useRegions().multi;
  const inUrl = useSearchParams().get("env");
  const asked = useOpenResource();
  // ?r= belongs to the environment beside it. While the two differ (that one is gone, or the header just switched), the
  // resource of the same name here isn't the one that was opened.
  const open = inUrl && inUrl !== env ? null : asked;
  const [view, setView] = useViewPref();
  const all = data ? [...data.services, ...data.infra] : [];
  const selected = open ? all.find((r) => r.key === open) : undefined;
  // A link to a resource this environment doesn't list says so. ?r= stays: a service created a moment ago opens once listed.
  const toast = useToast();
  const missing = open && data && !selected ? open : null;
  useEffect(() => {
    if (missing) toast.push({ tone: "info", title: `That resource isn't in ${label ?? env}`, body: "It may have been deleted or renamed. If it was just created, it opens here once AWS lists it." }, 6000);
  }, [missing, env, label, toast]);

  return (
    <LayoutGroup>
      <div className="mx-auto w-full max-w-[1400px] space-y-5 px-4 pb-10 pt-5 sm:px-6">
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
          <div className="flex min-w-0 grow basis-72 items-center gap-x-3">
            <h1 className={cx("flex min-w-0 items-center gap-x-3 [overflow-wrap:anywhere]", PAGE_TITLE)}>
              {label ?? env}
              {multi && region && <RegionBadge region={region} className="font-sans" />}
            </h1>
            <Link href="/dashboards" title="Your dashboards, the team's and the built-in ones (g h)" className="press inline-flex flex-none items-center gap-1.5 rounded-lg px-2 py-1 text-[13.5px] font-medium text-fg-3 hover:bg-panel-3 hover:text-fg pointer-coarse:min-h-10">
              <LayoutDashboard className="size-3.5" strokeWidth={1.75} /> Dashboards
            </Link>
            <Where text={[data?.frame.subtitle, !multi && region].filter(Boolean).join(" · ")} />
          </div>
          <div className="flex flex-wrap items-center gap-2 sm:gap-3">
            <NewResourceMenu env={env} />
            <Segmented
              id="ov-view"
              size="sm"
              value={view}
              onChange={setView}
              options={[
                { value: "table", label: <span className="inline-flex items-center gap-1"><Table2 className="size-3" />Services</span> },
                { value: "map", label: <span className="inline-flex items-center gap-1"><Network className="size-3" />Map</span> },
              ]}
            />
            {view === "map" && (
              <Link href={`/map?env=${encodeURIComponent(env)}`} title="Everything in the account around this environment: Lambda, queues, buckets, DNS…" className="press inline-flex h-7 items-center gap-1 rounded-lg px-2 text-xs font-medium text-fg-3 hover:bg-panel-3 hover:text-fg-2 pointer-coarse:h-9">
                <Cloud className="size-3" strokeWidth={1.75} /> Cloud map
              </Link>
            )}
            {data && <Summary summary={data.summary} />}
            <span className="flex items-center gap-1 text-xs text-fg-3">
              {raw ? <>checked <TimeAgo at={raw.checkedAt} /></> : null}
              <Button
                size="sm"
                variant="ghost"
                onClick={() => void sync()}
                disabled={syncing}
                aria-label="Refresh now"
                title="Refresh now: sync with AWS at once. In the background the console syncs every few minutes while someone is using it."
                className="!px-2"
              >
                <RefreshCw className={cx("size-3.5", (syncing || isValidating) && "animate-spin")} strokeWidth={1.75} />
              </Button>
            </span>
          </div>
        </div>

        <FreshnessBanner f={fresh} onRetry={() => void mutate()} />
        <IssuesStrip />

        {data?.source === "mock" && (
          <div className="flex items-start gap-2.5 rounded-xl border border-dashed border-line-strong px-3 py-2 text-[13px] text-fg-2">
            <FlaskConical className="mt-0.5 size-3.5 flex-none text-fg-3" strokeWidth={1.5} />
            <span>
              <b className="text-fg">Mock data.</b> Simulated clusters, rollouts and logs; actions change the simulation only. An admin connects your AWS account in{" "}
              <Link href="/settings/aws" className="text-accent hover:underline">
                Settings → AWS connection
              </Link>
              .
            </span>
          </div>
        )}

        {error && !data && (
          <div className="flex items-center gap-2 rounded-2xl border border-down/30 px-4 py-3 text-[14px] text-down">
            <AlertTriangle className="size-4 flex-none" strokeWidth={1.75} /> {(error as Error).message}
          </div>
        )}

        {/* Env, view and skeleton→content changes crossfade in place (no sideways slide). Keyed by the env: reusing the
            card instances of another one would glide them into the new layout. */}
        <AnimatePresence mode="popLayout" initial={false}>
          <motion.div key={`${env}:${view}:${data ? "ready" : "loading"}`} {...swap} className="space-y-6">
            {isLoading && !data ? <TablesSkeleton /> : data ? view === "map" && data.topology ? <Topology o={data} onOpen={openResource} /> : <OverviewTables o={data} onOpen={openResource} /> : null}
          </motion.div>
        </AnimatePresence>
      </div>

      <AnimatePresence>{selected && data && <ResourcePanel key={`${selected.env}/${selected.key}`} r={selected} overview={data} onClose={() => openResource(null)} onOpen={openResource} />}</AnimatePresence>
    </LayoutGroup>
  );
}

// The cluster, for whoever has to find it in AWS: cut short when the row is full, and left to the panels on phones.
const Where = ({ text }: { text: string }) => <p title={text} className="min-w-0 flex-1 truncate font-mono text-[12.5px] text-fg-3 max-sm:hidden">{text}</p>;

function Summary({ summary }: { summary: Record<State, number> }) {
  return (
    <motion.div layout transition={spring} className="relative flex items-center gap-0.5 rounded-lg border border-line px-1 py-0.5">
      <AnimatePresence mode="popLayout" initial={false}>
        {ORDER.filter((s) => summary[s] > 0).map((s) => (
          <motion.span
            key={s}
            layout="position"
            initial={{ opacity: 0, scale: 0.9 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.9 }}
            transition={spring}
            className="flex items-center gap-1.5 rounded-md px-2 py-1 text-xs"
            style={stateStyle(s)}
            title={STATE[s].label}
          >
            <StateDot state={s} className="!size-1.5" />
            <AnimatedNumber value={summary[s]} className="font-medium text-fg" />
            <span className="text-fg-3">{STATE[s].label.toLowerCase()}</span>
          </motion.span>
        ))}
      </AnimatePresence>
    </motion.div>
  );
}
