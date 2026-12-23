// The lines of a time range, newest page first. An answer with `pending` has no lines yet: ask again with the same filter
// and from/to = its `window`. Closing the request is all it takes to cancel.
import { handle, json, userOf } from "@/lib/server/http";
import { readRange } from "@/lib/server/logs";
import { filterOf, limitOf, scopeOf, windowOf } from "../ask";

export const GET = handle(async (req) => {
  userOf(req);
  const q = req.nextUrl.searchParams;
  return json(await readRange(await scopeOf(q), { window: windowOf(q), filter: filterOf(q), limit: limitOf(q), signal: req.signal }));
});
