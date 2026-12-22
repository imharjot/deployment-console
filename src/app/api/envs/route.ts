import { latestOverview, samplerStatus, worstState } from "@/lib/server/console";
import { listEnvs } from "@/lib/server/discovery";
import { handle, json, userOf } from "@/lib/server/http";

// Discovered environments, each with its worst state in the newest look at it, an open page's or the background sync's (no
// extra AWS calls). sampledAt is when that look began. One nobody has looked at for three sync intervals is stale: worst
// UNKNOWN with the reason, never its last good state. unread: what that look couldn't read.
export const GET = handle(async (req) => {
  userOf(req);
  const envs = await listEnvs();
  const now = Date.now();
  return json(envs.map((e) => {
    const o = latestOverview(e.id);
    const s = samplerStatus(e.id, now);
    return {
      ...e,
      worst: s.stale ? "UNKNOWN" : o ? worstState(o) : undefined,
      summary: o?.summary,
      sampledAt: s.sampledAt,
      stale: s.stale,
      ...(!s.stale && o?.freshness?.notes?.length ? { unread: o.freshness.notes } : {}),
      ...(s.reason ? { staleReason: s.reason } : {}),
    };
  }));
});
