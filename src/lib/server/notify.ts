// Turns console happenings into integration events: what an environment's looks amount to (../observation.ts decides
// which change is worth telling, and when a problem is over) and actions.
import "server-only";
import type { ConsoleEvent, ServiceEventType } from "../plugins/events.ts";
import type { EnvInfo, ResourceView, State } from "../types.ts";
import type { Alert } from "../observation.ts";
import { knownState, latestOverview, onAction, onTransition } from "./console.ts";
import { consoleUrl, emit, serviceUrl } from "./events.ts";

const TYPE: Partial<Record<State, ServiceEventType>> = { DOWN: "service.down", DEGRADED: "service.degraded", UP: "service.recovered" };

function stateEvent(type: ServiceEventType, env: EnvInfo, r: Pick<ResourceView, "key" | "name" | "state" | "reasons" | "signals">, previous: State, alert: Alert): ConsoleEvent {
  // "Recovered" after a rollback isn't "the new version works": the failed rollout is named with it.
  const rollout = (r.signals ?? []).filter((s) => s.source === "rollout").map((s) => s.text);
  return {
    type, at: Date.now(), url: consoleUrl(`/?env=${encodeURIComponent(env.id)}&r=${r.key}`), env: env.id, envLabel: env.label, protected: env.protected,
    key: r.key, name: r.name, state: r.state, previous, reasons: [...r.reasons, ...rollout], ...(alert.type === "recovered" ? { since: alert.since } : {}),
  };
}

export function startNotifications() {
  const g = globalThis as { __consoleNotify?: boolean };
  if (g.__consoleNotify) return;
  g.__consoleNotify = true;
  onTransition(({ env, r, previous, alert }) => {
    if (!alert) return;
    // How it is when the event had to wait: a state worth telling, or nothing (it was stopped, it is being deployed).
    const current = () => {
      const state = knownState(env.id, r.key);
      const type = state && TYPE[state];
      if (!type) return undefined;
      const o = latestOverview(env.id);
      const view = [...(o?.services ?? []), ...(o?.infra ?? [])].find((x) => x.key === r.key && x.state === state);
      return stateEvent(type, env, view ?? { ...r, state }, state === r.state ? previous : r.state, alert);
    };
    emit(stateEvent(`service.${alert.type}`, env, r, previous, alert), { current, ...(alert.reached ? { reached: `service.${alert.reached}` } : {}) });
  });
  onAction((a) => {
    emit({ type: "action", at: Date.now(), url: serviceUrl(a.env.id, a.target), env: a.env.id, envLabel: a.env.label, protected: a.env.protected, target: a.target, action: a.action, actor: a.user, reason: a.reason, result: a.result, detail: a.detail });
  });
}
