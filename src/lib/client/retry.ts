// When a failed request is asked again. SWR stops a view's own polling while its last answer is an error, so the retry
// alone decides how long a page stays on "refresh failed" once the server is back. SWR's own waits double up to 20
// minutes: after a restart of the console, every open tab would sit on old data for minutes.
import type { SWRConfiguration } from "swr";

const FIRST_MS = 5_000;
const LONGEST_MS = 15_000;

// 5 s, 10 s, then 15 s, each up to a fifth shorter so that the tabs of a team don't all ask at once.
export const retryAfter = (attempt: number, random = Math.random()) => Math.round(Math.min(FIRST_MS * attempt, LONGEST_MS) * (1 - random / 5));

export const retrySoon: NonNullable<SWRConfiguration["onErrorRetry"]> = (_error, _key, _config, revalidate, opts) => {
  setTimeout(() => void revalidate(opts), retryAfter(opts.retryCount));
};
