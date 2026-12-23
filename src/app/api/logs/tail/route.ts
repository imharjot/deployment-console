// Live: without a cursor the newest lines (with `older` to go back), with one what came since. Ask every 2 seconds; the
// reads of CloudWatch are shared by everyone who follows a service.
import { handle, json, userOf } from "@/lib/server/http";
import { logTail } from "@/lib/server/logs";
import { limitOf, scopeOf } from "../ask";

export const GET = handle(async (req) => {
  userOf(req);
  const q = req.nextUrl.searchParams;
  return json(await logTail(await scopeOf(q), q.get("cursor"), limitOf(q)));
});
