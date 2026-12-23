// How many lines of a time range match, by time and level. `pending` as in ../range.
import { handle, json, userOf } from "@/lib/server/http";
import { readHistogram } from "@/lib/server/logs";
import { filterOf, scopeOf, windowOf } from "../ask";

export const GET = handle(async (req) => {
  userOf(req);
  const q = req.nextUrl.searchParams;
  return json(await readHistogram(await scopeOf(q), { window: windowOf(q), filter: filterOf(q), signal: req.signal }));
});
