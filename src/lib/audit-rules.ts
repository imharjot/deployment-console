// The audit log keeps two rows per change: the intent, written before the call to AWS, and the result after it. This
// reads them back as one action, and says when the second never came. Pure; src/lib/server/audit.ts asks for the rows.
import type { AuditEntry, AuditOperation } from "./types.ts";

// A change has this long before a missing result means something: it is the lease a change holds without a heartbeat
// (mutation-core.ts), so anything still running has renewed it by then.
export const RESULT_GRACE_MS = 10 * 60_000;
// Rows written without an operation id (notes, dashboards, connections) are matched by who, what and where: a result
// belongs to the nearest such intent before it, at most this long ago.
export const PAIR_MS = 60 * 60_000;
// Decisions that are complete once written: what they allowed has rows of its own.
const NO_RESULT = new Set(["approval.approve"]);

const order = (a: AuditEntry, b: AuditEntry) => a.at - b.at || a.phase.localeCompare(b.phase);

// The rows of one action as one line. `id` names it when it has no operation id.
export function auditOperation(id: string, rows: AuditEntry[], now = Date.now()): AuditOperation {
  const entries = [...rows].sort(order);
  const first = entries[0];
  const last = entries.findLast((e) => e.phase === "result"); // a later check of the same change has the last word
  return {
    id: first.operationId ?? id, at: first.at, user: first.user, env: first.env, target: first.target, action: first.action, params: first.params,
    outcome: last ? (last.result ?? "unknown") : NO_RESULT.has(first.action) ? "ok" : now - first.at < RESULT_GRACE_MS ? "running" : "unrecorded",
    entries,
    ...(last ? { endedAt: last.at } : {}),
    ...(last?.detail ? { detail: last.detail } : {}),
    ...(first.region ? { region: first.region } : {}), ...(first.operationId ? { operationId: first.operationId } : {}),
    ...((first.reason ?? last?.reason) ? { reason: first.reason ?? last?.reason } : {}),
    ...(last?.verify !== undefined ? { verify: last.verify } : {}), ...(last?.verifyDetail ? { verifyDetail: last.verifyDetail } : {}),
  };
}

// Gives each result without an operation id to the nearest intent before it: intent → its results.
export function pairLoose<T extends AuditEntry>(intents: readonly T[], results: readonly T[]): Map<T, T[]> {
  const out = new Map<T, T[]>();
  for (const r of results) {
    const mine = intents.filter((i) => i.action === r.action && i.user === r.user && i.target === r.target && i.at <= r.at && r.at - i.at <= PAIR_MS);
    if (!mine.length) continue;
    const nearest = mine.reduce((a, b) => (b.at >= a.at ? b : a));
    out.set(nearest, [...(out.get(nearest) ?? []), r]);
  }
  return out;
}

// A finished action and the thing itself, in the words of the button that did it. An operation without words here keeps its
// own name.
const WORDS: Record<string, [did: string, what: string]> = {
  "services.restart": ["Restarted", "Restart"], "services.stop": ["Stopped", "Stop"], "services.start": ["Started", "Start"],
  "services.switch": ["Switched to", "Switch to"], // … revision 12
  "env.update": ["Changed variables", "Variable change"], "env.reveal": ["Revealed variable values", "Revealing variable values"],
  "provision.scale": ["Scaled", "Scaling"], "provision.run-task": ["Ran a one-off task", "One-off task"],
  "provision.create": ["Created", "Creation"], "provision.clone": ["Created as a copy", "Copy"], "provision.delete-service": ["Deleted", "Deletion"],
  "provision.add-host": ["Added a host", "Adding a host"], "provision.terminate-host": ["Terminated the host", "Terminating the host"],
  "provision.delete-security-group": ["Deleted the security group", "Deleting the security group"],
  "hosts.start": ["Started the instance", "Starting the instance"], "hosts.stop": ["Stopped the instance", "Stopping the instance"],
  "databases.start": ["Started the database", "Starting the database"], "databases.stop": ["Stopped the database", "Stopping the database"],
  "note.create": ["Added a note", "Adding a note"], "note.update": ["Edited a note", "Editing a note"], "note.delete": ["Deleted a note", "Deleting a note"],
  "approval.approve": ["Approved", "Approval"], "approval.reject": ["Rejected", "Rejection"],
  "ecs-connect.connect": ["Connected", "Connecting"], "ecs-connect.disconnect": ["Disconnected", "Disconnecting"],
};
const OUTCOME: Record<Exclude<AuditOperation["outcome"], "ok">, string> = {
  error: "failed", running: "in progress", unknown: "· outcome unknown", unrecorded: "· no result recorded",
};

// "Switched to revision 122", "Restart failed": an action for the timeline. The audit log shows the operation's own name.
export function actionTitle({ action, outcome, params }: Pick<AuditOperation, "action" | "outcome" | "params">): string {
  const words = Object.hasOwn(WORDS, action) ? WORDS[action] : undefined;
  if (!words) return `${action} ${outcome === "ok" ? "done" : OUTCOME[outcome]}`;
  const { to, desiredBefore: from, desiredAfter: n } = params;
  const rev = /:(\d+)$/.exec(String(to))?.[1];
  const revision = action === "services.switch" ? ` ${rev ? `revision ${rev}` : "another revision"}` : "";
  const count = action === "provision.scale" && typeof from === "number" && typeof n === "number" ? ` from ${from} to ${n}` : "";
  return outcome === "ok" ? `${words[0]}${revision}${count}` : `${words[1]}${revision}${count} ${OUTCOME[outcome]}`;
}

// "What changed", from the stored parameters, for the row's detail: nested values as short text, secrets never stored.
export function paramLines(params: Record<string, unknown>): [string, string][] {
  const text = (v: unknown): string => {
    if (v === null || v === undefined) return "";
    if (Array.isArray(v)) return v.map(text).filter(Boolean).join(", ");
    if (typeof v !== "object") return String(v);
    return Object.entries(v).flatMap(([k, x]) => (text(x) ? [`${k}: ${text(x)}`] : [])).join(" · ");
  };
  return Object.entries(params).map(([k, v]): [string, string] => [k, text(v)]).filter(([, v]) => v);
}
