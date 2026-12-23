// Outbound notifications. `emit()` is fire-and-forget: it never throws and never blocks the caller.
// Each enabled notify integration whose subscription matches gets the event (5 s timeout, one retry); every attempt is
// recorded in `deliveries`. The same news goes to an integration at most once a minute (flapping protection, createGate).
// State lives on globalThis: Next bundles instrumentation and routes separately, and both must share one cache.
import "server-only";
import { ciFailedEvent, createGate, describe, newFailures, route, type ConsoleEvent, type ServiceEventType, type Subscription } from "../plugins/events.ts";
import { PLUGINS } from "../plugins/registry.ts";
import type { Config, Plugin } from "../plugins/types.ts";
import type { CiRun } from "../types.ts";
import { runs } from "./ci.ts";
import { getDb } from "./db.ts";
import { knownRepos, listEnvs } from "./discovery.ts";
import { connectionState } from "./connection-state.ts";
import { errText } from "./errors.ts";
import { lastActiveAt } from "./presence.ts";
import { isActive, syncIntervalMs } from "../sync-rules.ts";
import { configOf, pruneDeliveries, readAll, recordDelivery } from "./plugins/store.ts";

// ---------- deep links ----------

const publicUrl = () => (process.env.CONSOLE_PUBLIC_URL || "http://localhost:3200").replace(/\/+$/, "");
export const consoleUrl = (path: string) => `${publicUrl()}${path.startsWith("/") ? path : `/${path}`}`;
export const serviceUrl = (env: string, id: string) => consoleUrl(`/?env=${encodeURIComponent(env)}&r=service:${encodeURIComponent(id)}`);

// ---------- delivery ----------

interface Target {
  id: string;
  enabled: boolean;
  capabilities: Plugin["capabilities"];
  subscription: Subscription;
  plugin: Plugin;
  cfg: Config;
}

const CACHE_MS = 10_000;
const TIMEOUT_MS = 5_000;
const KEEP_MS = 14 * 24 * 3600_000;

type EventsState = { targets?: { at: number; list: Promise<Target[]> }; gate: ReturnType<typeof createGate>; prunedAt: number };
const g = globalThis as { __consoleEvents?: EventsState };
const st = (g.__consoleEvents ??= { gate: createGate(60_000), prunedAt: 0 });

async function loadTargets(): Promise<Target[]> {
  const rows = await readAll();
  const out: Target[] = [];
  for (const p of PLUGINS) {
    const i = rows.get(p.id);
    if (!i?.enabled || !p.notify) continue;
    try {
      out.push({ id: p.id, enabled: true, capabilities: p.capabilities, subscription: i.subscription, plugin: p, cfg: configOf(p.fields, i.stored) });
    } catch (e) {
      console.error(JSON.stringify({ level: 40, msg: "integration config unreadable", integration: p.id, err: errText(e) }));
    }
  }
  return out;
}

function targets(): Promise<Target[]> {
  if (!st.targets || Date.now() - st.targets.at > CACHE_MS) {
    const list = loadTargets();
    st.targets = { at: Date.now(), list };
    list.catch(() => (st.targets = undefined));
  }
  return st.targets.list;
}

// Call after an integration is saved or removed so the next event sees it.
export function invalidateIntegrations() {
  st.targets = undefined;
}

const withTimeout = <T,>(p: Promise<T>, ms: number) =>
  Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(Object.assign(new Error("timed out"), { name: "TimeoutError" })), ms).unref?.())]);

const summary = (e: ConsoleEvent) => describe(e).title;

async function deliver(t: Target, e: ConsoleEvent): Promise<boolean> {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await withTimeout(t.plugin.notify!(t.cfg, e), TIMEOUT_MS + 500);
      await recordDelivery(t.id, e.type, true, `${summary(e)}${attempt > 1 ? " (after retry)" : ""}`).catch(() => {});
      return true;
    } catch (err) {
      await recordDelivery(t.id, e.type, false, `${summary(e)} — ${errText(err)}${attempt > 1 ? " (retry)" : ""}`).catch(() => {});
      if (attempt === 1) await new Promise((r) => setTimeout(r, 1_000));
    }
  }
  return false;
}

// What is known beside the event. current: what is true about its resource later on. reached: the worst that was said of
// the incident before.
interface Context { current?: () => ConsoleEvent | undefined; reached?: ServiceEventType }
// `only`: that integration asks again.
async function dispatch(e: ConsoleEvent, ctx: Context, only?: string) {
  const due = route(await targets(), e).filter((t) => {
    if (only && t.id !== only) return false;
    const wait = st.gate(t.id, e, Date.now(), !!only, ctx.reached && { type: ctx.reached, heard: t.subscription.types.includes(ctx.reached) });
    if (wait) setTimeout(() => void tell(ctx.current ? ctx.current() : e, ctx, t.id), wait).unref?.();
    return wait === 0;
  });
  await Promise.all(due.map((t) => deliver(t, e)));
  if (due.length && Date.now() - st.prunedAt > 3600_000) {
    st.prunedAt = Date.now();
    await pruneDeliveries(KEEP_MS);
  }
}

// The agent outbox (src/lib/server/agents/outbox.ts): delivers one event now and says which integrations failed, so
// only those are tried again later. `only` limits delivery to one integration (a retry). No dedupe: the outbox row
// itself guarantees each integration gets the event once it succeeds.
export async function deliverEvent(e: ConsoleEvent, only?: string): Promise<{ delivered: string[]; failed: string[] }> {
  const due = route(await targets(), e).filter((t) => !only || t.id === only);
  const results = await Promise.all(due.map(async (t) => [t.id, await deliver(t, e)] as const));
  return { delivered: results.filter(([, ok]) => ok).map(([id]) => id), failed: results.filter(([, ok]) => !ok).map(([id]) => id) };
}

const tell = (e: ConsoleEvent | undefined, ctx: Context, only?: string): void => {
  if (e) dispatch(e, ctx, only).catch((err) => console.error(JSON.stringify({ level: 40, msg: "event dispatch failed", type: e.type, err: errText(err) })));
};

// `ctx.current` is asked when the event has to wait for its turn (the same was said less than a minute ago).
export const emit = (e: ConsoleEvent, ctx: Context = {}): void => tell(e, ctx);

// Admin "Send test": bypasses subscriptions and dedupe, records the attempt, and throws so the UI can show why.
export async function sendTest(p: Plugin, cfg: Config, actor: string): Promise<string> {
  const e: ConsoleEvent = { type: "test", at: Date.now(), url: consoleUrl("/settings/integrations"), message: `Sent by ${actor} from Settings → Integrations.` };
  try {
    await withTimeout(p.notify!(cfg, e), TIMEOUT_MS + 500);
  } catch (err) {
    await recordDelivery(p.id, "test", false, `Test — ${errText(err)}`).catch(() => {});
    throw err;
  }
  await recordDelivery(p.id, "test", true, `Test sent by ${actor}`);
  return "Test notification delivered";
}

// ---------- CI watcher ----------

const HWM_KEY = "events.ci.hwm"; // JSON { repo: ms } — newest completed run already considered, per repo

async function checkCi(started: number) {
  const db = await getDb();
  const row = await db.get<{ value: string }>("SELECT value FROM settings WHERE key = ?", [HWM_KEY]);
  const marks = ((row && JSON.parse(row.value)) ?? {}) as Record<string, number>;
  const envs = await listEnvs();
  let changed = !row;
  for (const repo of await knownRepos()) {
    let list: CiRun[];
    try {
      list = await runs(repo, undefined);
    } catch {
      continue; // GitHub hiccup: try again next minute
    }
    // A repo seen for the first time starts at the watcher's start, so old failures are never announced.
    const { failed, hwm } = newFailures(list, marks[repo] ?? started);
    for (const r of failed) emit(ciFailedEvent(r, envs, consoleUrl("/ci")));
    if (hwm !== marks[repo]) {
      marks[repo] = hwm;
      changed = true;
    }
  }
  if (changed) await db.run("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", [HWM_KEY, JSON.stringify(marks)]);
}

export function startCiWatcher() {
  if (process.env.NEXT_PHASE === "phase-production-build") return;
  const w = globalThis as { __consoleCiWatcher?: ReturnType<typeof setInterval> };
  if (w.__consoleCiWatcher) return;
  const started = Date.now();
  // A repo seen for the first time starts at the watcher's start or the last switch of the AWS connection, whichever is
  // later: a new account's (or the demo's) earlier failures are never announced.
  // Paced like the AWS sync (src/lib/sync-rules.ts): every CONSOLE_SYNC_MINUTES while someone uses the console, not at all
  // otherwise. Failures that happen meanwhile are announced at the next check (the high-water marks are persisted).
  let lastCheck = 0;
  const tick = () => {
    const now = Date.now();
    if (lastCheck && (!isActive(lastActiveAt(), now) || now - lastCheck < syncIntervalMs(process.env) - 1_000)) return;
    lastCheck = now;
    checkCi(Math.max(started, connectionState().switchedAt ?? 0)).catch((e) => console.error(JSON.stringify({ level: 40, msg: "ci watcher failed", err: errText(e) })));
  };
  w.__consoleCiWatcher = setInterval(tick, 60_000);
  w.__consoleCiWatcher.unref?.();
  setTimeout(tick, 5_000).unref?.();
}
