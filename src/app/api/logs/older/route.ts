// The page before: `cursor` is the `older` of a page from the tail or a range. A filtered range needs its ?q= and ?level= again.
import { handle, json, userOf } from "@/lib/server/http";
import { readOlder } from "@/lib/server/logs";
import { filterOf, limitOf, scopeOf } from "../ask";

export const GET = handle(async (req) => {
  userOf(req);
  const q = req.nextUrl.searchParams;
  return json(await readOlder(await scopeOf(q), q.get("cursor"), { filter: filterOf(q), limit: limitOf(q), signal: req.signal }));
});
