// The lines around one line, named by ?logGroup=&stream=&ts=&hash=&copy= (lineHash() of its text, and which of several identical
// lines it is; ?group= is the inventory key of a group opened on its own); ?around=service adds the service's other tasks and containers. ?cursor= goes on from either end.
import { handle, json, userOf } from "@/lib/server/http";
import { logContext, moreContext } from "@/lib/server/logs";
import { limitOf, scopeOf } from "../ask";

export const GET = handle(async (req) => {
  userOf(req);
  const q = req.nextUrl.searchParams;
  const scope = await scopeOf(q);
  const cursor = q.get("cursor");
  const limit = Math.min(1_000, limitOf(q, 100));
  if (cursor) return json(await moreContext(scope, cursor, limit));
  return json(await logContext(scope, {
    stream: q.get("stream") ?? "", group: q.get("logGroup") ?? undefined, ts: q.get("ts") ? Number(q.get("ts")) : NaN,
    hash: q.get("hash") ?? undefined, copy: Number(q.get("copy")) || 0, limit, whole: q.get("around") === "service",
  }));
});
