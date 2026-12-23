// What the header may say about issues. "All clear" is a claim that something was checked: it needs a recent, successful
// answer and environments that were read lately, in full. Everything else says that it doesn't know (yet). What couldn't
// be read is kept apart from what is broken. Pure.
export type IssuesStatus = "checking" | "unknown" | "nothing" | "clear" | "partial" | "unread" | "issues";

export const ISSUES_STALE_MS = 60_000; // the shell asks every 10 s (20 s on weak devices); a minute old isn't "now"

export function issuesStatus(
  i: {
    issues?: readonly { state: string }[]; // the last good answer; undefined = none yet
    at?: number; // when that answer arrived
    failed: boolean; // the last request failed
    envs?: readonly { sampledAt?: number; unread?: readonly string[] }[]; // the environments behind the answer; undefined = not loaded
  },
  now: number,
): IssuesStatus {
  if (i.issues?.some((x) => x.state !== "UNKNOWN")) return "issues"; // kept through a failed refresh: known problems don't vanish because the console can't look
  if (i.failed) return "unknown";
  if (i.issues?.length) return "unread";
  if (!i.issues || !i.at || now - i.at >= ISSUES_STALE_MS || !i.envs) return "checking";
  if (!i.envs.length) return "nothing";
  if (!i.envs.every((e) => e.sampledAt)) return "checking";
  return i.envs.some((e) => e.unread?.length) ? "partial" : "clear";
}

const TOLD_MS = 60 * 60_000;

// The last time monitoring stood still, for as long as it still explains what is on screen: an hour. Nobody can see a
// pause that is going on, because looking at the console ends it.
export const pauseToTell = <P extends { to: number }>(pause: P | null | undefined, now: number): P | undefined =>
  pause && now && now - pause.to < TOLD_MS ? pause : undefined;
