import { latestOverview } from "@/lib/server/console";
import { listEnvs } from "@/lib/server/discovery";
import { handle, json, userOf } from "@/lib/server/http";
import { applyPerms } from "@/lib/server/identity";

// Every resource in every environment (name, kind, state, and what this person may do to a service) for the command
// palette — from the sampler, no AWS calls.
export const GET = handle(async (req) => {
  const user = userOf(req);
  const envs = await listEnvs();
  const rows = await Promise.all(envs.map(async (e) => {
    const latest = latestOverview(e.id);
    if (!latest) return [];
    const o = await applyPerms(latest, user);
    return [...o.services, ...o.infra].map((r) => ({ env: e.id, envLabel: e.label, key: r.key, id: r.id, kind: r.kind, name: r.name, subtitle: r.subtitle, state: r.state, logs: r.tabs.includes("logs"), ...(r.kind === "service" ? { actions: r.actions } : {}) }));
  }));
  return json(rows.flat());
});
