"use client";
// The Incident view (/incident, or the home page when chosen): one page for whoever is on call, over every environment and
// read-only for everyone. A block per open issue (firing alarms are issues, so there is one count), then the requests,
// errors and latency of the environments they are in, deployments, failing CI and approvals, over one time range. Each part
// shows only what the viewer may see.
import Link from "next/link";
import { useRouter } from "next/navigation";
import { CircleCheck, CopyPlus, House, Siren } from "lucide-react";
import { useMemo } from "react";
import { useSWRConfig } from "swr";
import { TimeRangePicker, useTimeRange } from "@/components/time-range";
import { useToast } from "@/components/toast";
import { Button, Chip } from "@/components/ui";
import { incidentWidgets, regionMatches, type Dashboard } from "@/lib/dashboards";
import { noIssuesText, requestEnvs } from "@/lib/incident";
import { last } from "@/lib/timerange";
import { Page, PageHeader } from "@/app/_components/page-frame";
import { send, useIssues, usePrefs, useRefresh, useRegionNow } from "./data";
import { Loading, WidgetError } from "./frame";
import { DashboardGrid } from "./grid";
import { IssueBlocks } from "./incident-issues";

const SIX_HOURS = last(360);

export function IncidentView({ home }: { home?: boolean }) {
  const r = useIssues();
  const region = useRegionNow();
  const [range, setRange, problem] = useTimeRange(SIX_HOURS);
  const inRegion = (id: string) => regionMatches(region, r.envs.find((e) => e.id === id)?.region);
  const issues = r.issues.filter((i) => inRegion(i.env));
  const elsewhere = r.issues.length - issues.length;
  // The same board until other environments are concerned, not a new one at every poll.
  const about = r.data ? requestEnvs(issues, r.envs.filter((e) => inRegion(e.id))).join(",") : "";
  const board = useMemo(() => incidentWidgets(about ? about.split(",") : []), [about]);
  const { prefs, set } = usePrefs();
  const isHome = prefs?.home === "incident";
  const toast = useToast();
  const router = useRouter();
  const refresh = useRefresh();
  const { mutate } = useSWRConfig();

  const setHome = async () => {
    try {
      await set({ home: isHome ? null : "incident" });
      toast.push({ tone: "ok", title: isHome ? "Home page is the Overview again" : "The Incident view is your home page" }, 3000);
    } catch (e) {
      toast.push({ tone: "error", title: "Couldn't change your home page", body: (e as Error).message });
    }
  };
  const copy = async () => {
    try {
      const out = await send<{ dashboard: Dashboard }>("POST", "/api/dashboards", { name: "Incident", template: "incident", widgets: board });
      await Promise.all([refresh("/api/dashboards"), mutate("/api/dashboards")]);
      router.push(`/dashboards/${out.dashboard.id}`);
    } catch (e) {
      toast.push({ tone: "error", title: "Couldn't copy the board", body: (e as Error).message });
    }
  };

  const none = r.status === "issues" || r.status === "unread" ? undefined : r.status;
  return (
    <Page width="wide">
      <PageHeader
        title={
          <span className="inline-flex items-center gap-2">
            <Siren className="size-5 flex-none text-fg-3" strokeWidth={1.75} aria-hidden /> Incident view
          </span>
        }
        description="What is wrong in any environment, since when, and what changed before it."
        status={home && <Link href="/?view=overview" className="text-accent hover:underline">Overview</Link>}
        actions={
          <>
            {issues.length > 0 && <Chip tone="bad" className="tabular-nums">{issues.length} open issue{issues.length === 1 ? "" : "s"}</Chip>}
            <TimeRangePicker value={range} onChange={setRange} problem={problem} />
            <Button
              variant={isHome ? "secondary" : "ghost"}
              aria-pressed={isHome}
              onClick={setHome}
              disabled={!prefs}
              title={isHome ? "Make the Overview your home page again" : "Open this view when you open the console"}
            >
              <House className="size-3.5" aria-hidden /> {isHome ? "Home page" : "Set as my home page"}
            </Button>
            <Button variant="ghost" onClick={copy} title="A dashboard of your own from this board, to change">
              <CopyPlus className="size-3.5" aria-hidden /> Copy to my dashboards
            </Button>
          </>
        }
      />
      {r.error && !r.data && <WidgetError error={r.error} onRetry={r.reload} />}
      {r.error && r.data && (
        <p role="status" className="text-[13.5px] text-degraded">The last check of the issues failed: {r.error.message}. These are from before.</p>
      )}
      {issues.length > 0 ? <IssueBlocks issues={issues} />
        : !r.data ? !r.error && <Loading rows={2} />
          : none && (
            <p className="flex min-h-11 items-center gap-2 rounded-2xl border border-line bg-panel px-3.5 py-2 text-[14px] text-fg-2 shadow-card">
              {none === "clear" && <CircleCheck className="size-4 flex-none text-up" aria-hidden />} {noIssuesText(none)}
            </p>
          )}
      {elsewhere > 0 && <p className="text-[13.5px] text-fg-3">{elsewhere} more in regions the region filter leaves out.</p>}
      {/* After the issues have answered once: their blocks would push everything here down, under someone's pointer. */}
      {(r.data || r.error) && <DashboardGrid widgets={board.filter((w) => w.type !== "issues")} range={range} />}
    </Page>
  );
}
