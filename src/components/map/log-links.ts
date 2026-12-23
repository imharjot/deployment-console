// Where a resource's logs open: the log groups it writes to (the inventory's "logs" connections), each as a link to the
// Logs page. The page gets the group's inventory key and looks the group up itself, so a link can't name any other
// group. Pure (tested in log-links.test.ts).
import { confidenceRank, type Edge, type Resource, type ResourceKind } from "../../lib/inventory/types.ts";

const WRITERS = new Set<ResourceKind>(["ecs-service", "lambda", "codebuild-project"]);

export interface LogLink {
  href: string;
  label: string; // which logs, when there are several: "container api", "build logs", else the group's name
}

const link = (group: Resource, env: string | undefined, label: string): LogLink => ({
  href: `/logs?${new URLSearchParams({ group: group.key, ...(env ? { env } : {}) })}`,
  label,
});

// The surest connection first; a group nothing listed (deleted, or its read was refused) has no link.
export function logLinks(r: Resource, edges: readonly Edge[], byKey: ReadonlyMap<string, Resource>): LogLink[] {
  if (r.kind === "log-group") return [link(r, r.env, r.name)];
  if (!WRITERS.has(r.kind)) return [];
  return edges
    .filter((e) => e.kind === "logs" && e.from === r.key && byKey.get(e.to)?.kind === "log-group")
    .sort((a, b) => confidenceRank(a.confidence) - confidenceRank(b.confidence) || a.to.localeCompare(b.to))
    .map((e) => {
      const group = byKey.get(e.to)!;
      return link(group, group.env ?? r.env, e.label && !/convention/.test(e.label) ? e.label : group.name);
    });
}
