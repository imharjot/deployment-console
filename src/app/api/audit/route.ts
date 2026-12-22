import { askedRange } from "@/lib/server/asked-range";
import { auditPage } from "@/lib/server/audit";
import { withVerification } from "@/lib/server/console";
import { listEnvs } from "@/lib/server/discovery";
import { handle, json, userOf } from "@/lib/server/http";

// The audit log, one row per action: ?env=, ?region=, ?q=, ?range= or ?from=&to=, ?limit= (1-200, default 100) and the
// ?cursor= a page answered.
export const GET = handle(async (req) => {
  userOf(req);
  const p = req.nextUrl.searchParams;
  const n = Math.trunc(Number(p.get("limit")));
  const window = askedRange(p);
  const region = p.get("region");
  return json(await auditPage({
    env: p.get("env") || undefined,
    region: region ? { id: region, envs: (await listEnvs()).filter((e) => e.region === region).map((e) => e.id) } : undefined,
    q: p.get("q")?.slice(0, 200) || undefined,
    from: window?.start, to: window?.end,
    cursor: p.get("cursor") || undefined,
    limit: n >= 1 ? Math.min(n, 200) : undefined,
  }, withVerification));
});
