// The services of an environment whose logs the console can show, for the Logs page's picker. From discovery's catalog,
// the list every log route checks ids against, so a service offered here is a service they accept — and never from the
// overview, whose health probes, metrics and GitHub calls are slow exactly when people need the logs. `state` is the
// sampler's last value, absent until it has one. An empty list means there are none: when they couldn't be read it is a 503.
import { latestOverview } from "@/lib/server/console";
import { envOf, handle, json, userOf } from "@/lib/server/http";
import { loggedCatalog } from "@/lib/server/logs";
import type { LogService } from "@/lib/log-services";

export const GET = handle(async (req) => {
  userOf(req);
  const env = envOf(req.nextUrl.searchParams.get("env"));
  const states = new Map(latestOverview(env)?.services.map((s) => [s.id, s.state]));
  const list = [...(await loggedCatalog(env)).meta.values()].filter((m) => m.logs && !m.hidden);
  list.sort((a, b) => Number(a.infra) - Number(b.infra) || a.name.localeCompare(b.name)); // the overview's order
  return json(list.map((m): LogService => {
    const containers = [...m.logs!.map((l) => ({ name: l.container })), ...(m.unread ?? []).map((u) => ({ name: u.container, why: u.why }))];
    return { id: m.id, name: m.name, state: states.get(m.id), ...(m.self ? { self: true } : {}), ...(containers.length > 1 ? { containers } : {}) };
  }));
});
