// What the header may say about issues. "All clear" is a claim that something was checked: it needs a recent, successful
// answer and environments the sampler has read. Everything else says that it doesn't know (yet). Pure.
export type IssuesStatus = "checking" | "unknown" | "nothing" | "clear" | "issues";

export const ISSUES_STALE_MS = 60_000; // the shell asks every 10 s (20 s on weak devices); a minute old isn't "now"

export function issuesStatus(
  i: {
    count?: number; // open issues in the last good answer; undefined = no good answer yet
    at?: number; // when that answer arrived
    failed: boolean; // the last request failed
    envs?: readonly { sampledAt?: number }[]; // the environments behind the answer; undefined = not loaded
  },
  now: number,
): IssuesStatus {
  if (i.count) return "issues"; // kept through a failed refresh: known problems don't vanish because the console can't look
  if (i.failed) return "unknown";
  if (i.count === undefined || !i.at || now - i.at >= ISSUES_STALE_MS || !i.envs) return "checking";
  if (!i.envs.length) return "nothing";
  return i.envs.every((e) => e.sampledAt) ? "clear" : "checking";
}
