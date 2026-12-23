import { assertRepo, runs } from "@/lib/server/ci";
import { HttpError } from "@/lib/server/errors";
import { handle, json, userOf } from "@/lib/server/http";
import { RUN_STATUSES } from "@/lib/ci-rules";

const moment = (v: string | null, name: string) => {
  if (v === null) return undefined;
  const t = Date.parse(v);
  if (!Number.isFinite(t)) throw new HttpError(400, `${name} must be a date and time`);
  return t;
};

// A page of ?repo='s runs, newest first (fewer than 25 = no older ones): ?branch=, ?status=, and ?from= / ?to= on when a run
// was created. The next page is ?to= the oldest run's createdAt; runs of that same second come twice.
export const GET = handle(async (req) => {
  userOf(req);
  const q = req.nextUrl.searchParams;
  const status = q.get("status") || undefined;
  if (status && !RUN_STATUSES.includes(status as (typeof RUN_STATUSES)[number])) throw new HttpError(400, `status must be one of ${RUN_STATUSES.join(", ")}`);
  return json(await runs(await assertRepo(q.get("repo")), q.get("branch") || undefined, { status, from: moment(q.get("from"), "from"), to: moment(q.get("to"), "to") }));
});
