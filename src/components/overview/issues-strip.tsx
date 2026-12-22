"use client";
// Above the Overview: what is wrong right now in any environment, worst first, each line a link to where it is dealt
// with. Nothing at all when everything was checked and is fine (the header says so). After a pause it says that nobody
// was watching, so a green page is not taken for a quiet night.
import { PauseCircle } from "lucide-react";
import Link from "next/link";
import { useEnvList } from "@/lib/client/env";
import { pauseToTell } from "@/lib/issues-status";
import type { Issue } from "@/lib/types";
import { IssueBadge, IssueSince, IssuesProblem, PausedNote, issueHref, useIssues, useMonitoring } from "../issues";
import { cx, useClockAt } from "../ui";

const SHOWN = 3;
const openAll = () => window.dispatchEvent(new Event("console:issues"));
const ROW = "px-3 py-2 text-[13.5px]";
const LINE = `flex flex-wrap items-center gap-x-3 gap-y-1 ${ROW}`;

export function IssuesStrip() {
  const { issues, status, problem } = useIssues();
  const last = useMonitoring()?.lastPause;
  const now = useClockAt((n) => (n && pauseToTell(last, n) ? n + 60_000 : undefined));
  const pause = pauseToTell(last, now);
  const known = issues.filter((i) => i.state !== "UNKNOWN");
  const unread = issues.length - known.length;
  const more = known.length - SHOWN;
  if (!issues.length && !problem && !pause) return null;
  return (
    <section aria-label="Current issues" className={cx("divide-y divide-line overflow-hidden rounded-xl border bg-panel", known.length ? "border-down/30" : "border-line")}>
      {known.slice(0, SHOWN).map((i) => <IssueLine key={`${i.env}:${i.key}`} i={i} />)}
      {(more > 0 || unread > 0) && (
        <button type="button" onClick={openAll} className="block w-full px-3 py-1.5 text-left text-[13px] font-medium text-accent hover:bg-panel-2 focus-visible:outline-offset-[-2px] pointer-coarse:min-h-10">
          {[more > 0 && `${more} more issue${more === 1 ? "" : "s"}`, unread > 0 && `${unread} thing${unread === 1 ? "" : "s"} that couldn't be read`].filter(Boolean).join(", and ")}
        </button>
      )}
      <IssuesProblem className={ROW} />
      {pause && (
        <div role="status" className={cx(LINE, "!flex-nowrap text-fg-2")}>
          <PauseCircle className="size-4 flex-none text-fg-3" strokeWidth={1.75} aria-hidden />
          <div className="min-w-0">
            <PausedNote pause={pause} />
            {status === "checking" && <p className="text-fg-3">Checking every environment now…</p>}
          </div>
        </div>
      )}
    </section>
  );
}

function IssueLine({ i }: { i: Issue }) {
  const several = (useEnvList().data?.length ?? 0) > 1;
  return (
    <Link href={issueHref(i)} className={cx(LINE, "transition-colors duration-150 hover:bg-panel-2 focus-visible:outline-offset-[-2px] pointer-coarse:min-h-11")}>
      <IssueBadge issue={i} />
      <span className="font-medium">{i.name}{several && i.envLabel && <span className="font-normal text-fg-3"> · {i.envLabel}</span>}</span>
      <span className="min-w-0 flex-1 truncate text-fg-2 max-sm:order-last max-sm:basis-full max-sm:whitespace-normal max-sm:[overflow-wrap:anywhere]" title={i.reasons.join(" · ")}>{i.reasons.join(" · ")}</span>
      <span className="flex-none [&>div]:mt-0"><IssueSince issue={i} /></span>
    </Link>
  );
}
