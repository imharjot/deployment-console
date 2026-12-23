"use client";
// What is wrong right now, in every environment: the one request behind it, and the drawer the header's button opens. The
// strip above the Overview (overview/issues-strip.tsx) reads the same answer, so the two never disagree.
import { AnimatePresence } from "motion/react";
import { AlertTriangle, CheckCircle2, CircleDashed, Lock, Siren, X } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import useSWR from "swr";
import { loadedAt, trackedJson, useEnvList } from "@/lib/client/env";
import { useLeavingRouter } from "@/lib/client/unsaved";
import { ISSUES_STALE_MS, issuesStatus, type IssuesStatus } from "@/lib/issues-status";
import type { Issue, ResourceSignal } from "@/lib/types";
import { Row, Sheet, useFresh } from "./motion";
import { STATE, StateBadge } from "./state";
import { Button, Chip, IconButton, TimeAgo, cx, useClockAt } from "./ui";

// Problems in every discovered environment, from the newest look at each (one request, any number of envs), and how much
// that answer is worth: an empty list from a failed, old or missing answer is not "All clear" (issuesStatus).
export function useIssues() {
  const { data, error, mutate } = useSWR<Issue[]>("/api/issues", trackedJson, { refreshInterval: 10_000, keepPreviousData: true });
  const envs = useEnvList().data;
  const list = Array.isArray(data) ? data : undefined; // the header renders on every page: never crash it on a bad body
  const at = loadedAt("/api/issues");
  const now = useClockAt(() => (at ? at + ISSUES_STALE_MS : undefined)); // re-renders once, when the answer turns old
  const problem = error ? (error as Error).message : data && !list ? "Unexpected response from the server." : undefined;
  return {
    issues: list ?? [], // worst first, as the server sorted them
    broken: (list ?? []).filter((x) => x.state !== "UNKNOWN").length,
    status: issuesStatus({ issues: list, at, failed: !!problem, envs }, now),
    loaded: !!list,
    at,
    problem,
    checked: { envs: (envs ?? []).map((e) => ({ label: e.label, at: e.sampledAt, unread: e.unread ?? [] })), oldest: Math.min(...(envs ?? []).map((e) => e.sampledAt ?? Infinity)), resources: (envs ?? []).reduce((n, e) => n + Object.values(e.summary ?? {}).reduce((a, b) => a + b, 0), 0) },
    retry: () => mutate(),
  };
}

// The issues button and the drawer's empty state, per status. "issues" shows the count instead.
const ISSUES_LABEL: Record<Exclude<IssuesStatus, "issues" | "unread">, string> = { checking: "Checking…", unknown: "Issues unknown", nothing: "Nothing to check", partial: "Partly checked", clear: "All clear" };
export function issuesText(status: IssuesStatus, broken: number, all: number): string {
  if (status === "issues") return `${broken} issue${broken === 1 ? "" : "s"}`;
  return status === "unread" ? `${all} unreadable` : ISSUES_LABEL[status];
}
export function IssuesIcon({ status, className }: { status: IssuesStatus; className: string }) {
  if (status === "clear") return <CheckCircle2 className={cx(className, "text-up")} strokeWidth={1.75} />;
  if (status === "issues" || status === "unknown" || status === "partial") return <AlertTriangle className={className} strokeWidth={1.75} />;
  return <CircleDashed className={className} strokeWidth={1.75} />;
}

function RetryIssues({ retry }: { retry(): Promise<unknown> }) {
  const [busy, setBusy] = useState(false);
  return (
    <Button size="sm" disabled={busy} onClick={() => { setBusy(true); void retry().catch(() => {}).finally(() => setBusy(false)); }}>
      {busy ? "Retrying…" : "Retry"}
    </Button>
  );
}

const SIGNAL_LABEL = { alarm: "Alarm", requests: "Failing requests", rollout: "Failed rollout" } as const;
// The last look at the issues failed: why, how old what is still listed is, and Retry. Nothing while the answer is good.
export function IssuesProblem({ className }: { className?: string }) {
  const { loaded, at, problem, retry } = useIssues();
  if (!problem) return null;
  return (
    <div role="status" className={cx("flex items-center justify-between gap-3 text-degraded", className)}>
      <span className="min-w-0 [overflow-wrap:anywhere]">{loaded ? <>As of <TimeAgo at={at} />; the last refresh failed: {problem}</> : <>The console couldn&apos;t check for issues: {problem}</>}</span>
      <RetryIssues retry={retry} />
    </div>
  );
}

// What the row says it is: the state of the resource, or what else points at one that is up.
export function IssueBadge({ issue }: { issue: Issue }) {
  return issue.source === "state" ? <StateBadge state={issue.state} /> : <Chip tone="warn">{SIGNAL_LABEL[issue.source]}</Chip>;
}

// The words before the moment it began: "down since", "firing since", "failed". A state's word is only used for the state of
// the resource itself. The console says "at least" for what was already so when it first looked.
export function sinceWords(issue: Issue): string {
  if (issue.kind === "env") return "last checked";
  if (issue.source === "rollout") return "failed"; // over: what runs now may be fine
  const word = { state: STATE[issue.state].label.toLowerCase(), alarm: "firing", requests: "failing" }[issue.source];
  return `${word} ${issue.since ? "" : "at least "}since`;
}

export function IssueSince({ issue }: { issue: Issue }) {
  const at = issue.since ?? issue.seenSince;
  if (!at) return null;
  const word = sinceWords(issue);
  return <div className="mt-1 text-[12px] text-fg-3">{word} <TimeAgo at={at} /></div>;
}

// What stands beside a resource's state, with its age on the reader's clock: "alarm cpu-high: … · since 3m ago". A failed
// rollout is a moment, not a spell: "last rollout failed and was rolled back: … · 3m ago".
export function SignalText({ s }: { s: ResourceSignal }) {
  return <>{s.text}{s.since && <> · {s.source !== "rollout" && "since "}<TimeAgo at={s.since} /></>}</>;
}

// Where an issue opens. A whole-environment row (not checked lately) opens the environment, not a resource panel.
export const issueHref = (i: Issue) => i.href ?? `/?env=${encodeURIComponent(i.env)}${i.kind === "env" ? "" : `&r=${encodeURIComponent(i.key)}`}`;

// How the background sync is paced, and its last pause. Whoever asks is using the console, so no pause is going on.
export const useMonitoring = () => useSWR<{ intervalMs: number; lastPause: { from: number; to: number } | null }>("/api/sync", trackedJson).data;

// The last time monitoring stood still: with nobody here nothing is checked and no alert is sent.
export function PausedNote({ pause, className }: { pause: { from: number; to: number }; className?: string }) {
  return <p className={className}>Monitoring was paused from <TimeAgo at={pause.from} /> to <TimeAgo at={pause.to} />: nothing was checked and no alerts were sent.</p>;
}

function Monitoring() {
  const s = useMonitoring();
  if (!s) return null;
  return (
    <div className="space-y-1 text-[12px] leading-relaxed text-fg-3">
      {s.lastPause && <PausedNote pause={s.lastPause} />}
      <p>Everything is checked every {Math.round(s.intervalMs / 60_000)} min while someone uses the console. After 15 min without anyone, monitoring pauses and no alerts are sent.</p>
    </div>
  );
}

export function IssuesDrawer({ onClose }: { onClose(): void }) {
  const { issues, loaded, status, problem, checked, retry } = useIssues();
  const { fresh } = useFresh(loaded ? issues.map((i) => `${i.env}:${i.key}`) : undefined);
  const router = useLeavingRouter();
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  return (
    <Sheet onClose={onClose} as="aside" z="z-[70]" aria-label="Issues" className="flex h-full w-full flex-col overflow-hidden border-l border-line bg-panel shadow-float sm:w-[440px] sm:rounded-l-2xl">
      <div className="flex items-start justify-between gap-3 border-b border-line px-5 pb-4 pt-[max(1rem,env(safe-area-inset-top))]">
        <div>
          <div className="font-display text-[26px] leading-tight">Issues</div>
          <div className="mt-0.5 text-xs text-fg-3">Down, degraded, alarms, failing requests, failed rollouts and what couldn&apos;t be read, in every environment</div>
        </div>
        <IconButton label="Close (Esc)" onClick={onClose}><X className="size-4" /></IconButton>
      </div>
      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain p-3 sm:p-4">
        {status !== "issues" && status !== "unread" ? (
          <div role="status" className="fade-in grid place-items-center gap-2 px-4 py-20 text-center">
            <IssuesIcon status={status} className={cx("size-6", status === "unknown" || status === "partial" ? "text-degraded" : status !== "clear" && "text-fg-3")} />
            <div className="font-display text-2xl">{ISSUES_LABEL[status]}</div>
            <div className="text-xs leading-relaxed text-fg-3">
              {status === "clear" || status === "partial" ? (
                <>
                  <p>{status === "clear" ? "No service down, no alarm firing, no rise in failing requests." : "Nothing wrong in what could be read."} {checked.resources} resource{checked.resources === 1 ? "" : "s"} checked:</p>
                  <ul className="mt-1.5">
                    {checked.envs.map((e) => (
                      <li key={e.label} className="[overflow-wrap:anywhere]">{e.label} · <TimeAgo at={e.at} />{e.unread.length > 0 && <span className="text-degraded"> · couldn&apos;t read {e.unread.join("; ")}</span>}</li>
                    ))}
                  </ul>
                </>
              ) : status === "unknown" ? (
                <>The console couldn&apos;t read the issues: {problem}</>
              ) : status === "nothing" ? (
                "No environment has been found yet."
              ) : (
                "Waiting for the first full check of every environment."
              )}
            </div>
            {status === "unknown" && <RetryIssues retry={retry} />}
          </div>
        ) : (
          <IssuesProblem className="rounded-2xl border border-degraded/25 bg-degraded/8 px-3.5 py-2.5 text-xs" />
        )}
        <AnimatePresence>
          {issues.map((i) => (
            <Row as="div" key={`${i.env}:${i.key}`} fresh={fresh.has(`${i.env}:${i.key}`)} className="rounded-2xl">
              <button
                onClick={() => {
                  onClose();
                  router.push(issueHref(i));
                }}
                className="press block w-full rounded-2xl border border-line bg-panel p-3.5 text-left hover:border-line-strong hover:bg-panel-2 [--press-scale:0.985]"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className={cx("eyebrow inline-flex flex-none items-center gap-1", i.protected && "!text-down")}>
                      {i.protected && <Lock className="size-2.5" />}
                      {i.envLabel}
                    </span>
                    <span className="truncate text-[14px] font-medium">{i.name}</span>
                  </div>
                  <IssueBadge issue={i} />
                </div>
                <div className="mt-1.5 text-xs leading-relaxed text-fg-2 [overflow-wrap:anywhere]">{i.reasons.join(" · ")}{i.state === "UNKNOWN" && i.kind !== "env" && " · trying again"}</div>
                <IssueSince issue={i} />
              </button>
            </Row>
          ))}
        </AnimatePresence>
      </div>
      <div className="flex-none space-y-2.5 border-t border-line px-5 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
        <Monitoring />
        <Link href="/incident" onClick={onClose} className="press inline-flex items-center gap-2 rounded-lg text-[14px] font-medium text-fg-2 hover:text-fg pointer-coarse:min-h-10">
          <Siren className="size-4 text-fg-3" strokeWidth={1.75} /> Open the incident view
        </Link>
      </div>
    </Sheet>
  );
}
