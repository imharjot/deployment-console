import { askedRange } from "@/lib/server/asked-range";
import { activity } from "@/lib/server/changes";
import { envOf, handle, json, userOf } from "@/lib/server/http";
import { last, resolveRange } from "@/lib/timerange";

// What changed in ?env=, newest first, over ?range= or ?from=&to= (the last 24 hours without one). ?events=all adds every
// ECS event as a row of its own.
export const GET = handle(async (req) => {
  userOf(req);
  const p = req.nextUrl.searchParams;
  const { start, end } = askedRange(p) ?? resolveRange(last(1440));
  return json(await activity(envOf(p.get("env")), { from: start, to: end }, { events: p.get("events") === "all" }));
});
