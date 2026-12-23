"use client";
// The frame around every page: sidebar (a sheet on phones), header, the tabs of a section, and the keys that work anywhere.
// What is in the menu, and which pages have the header's environment switch, is decided in src/lib/nav.ts.
import { AnimatePresence, motion } from "motion/react";
import { AlertTriangle, Bookmark, ChevronDown, Command, Globe, Keyboard, Lock, Menu, PanelLeftClose, PanelLeftOpen, Search, ShieldOff, X } from "lucide-react";
import Link from "next/link";
import { Suspense, useCallback, useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import { installConnectionHeader, pinPageConnection } from "@/lib/client/connection";
import { loadedAt, overviewKey, useCachedOverview, useCapability, useEnv, useEnvList, useSavedViews, type EnvListItem } from "@/lib/client/env";
import { effectiveOverview, groupByRegion } from "@/lib/client/format";
import { REGION_EVENT, readRegionFilter, regionLabel, useRegionFilter, useRegions, type RegionFilter } from "@/lib/client/region";
import { useShownPath } from "@/lib/client/shown-page";
import { useLeavingRouter } from "@/lib/client/unsaved";
import { PAGES, entryOf, menuFor, pageOf } from "@/lib/nav";
import { STATE_RANK } from "@/lib/status";
import type { EnvName, EnvOverview, State } from "@/lib/types";
import { Modal, Sheet, spring } from "./motion";
import { STATE, StateDot } from "./state";
import { IconButton, Kbd, LogoMark, RegionBadge, TimeAgo, cx, useClockAt, useEdgeFade } from "./ui";
import { ApprovalsBadge } from "./approvals-badge";
import { AssistantRoot } from "./assistant/root";
import { AskButton, EmergencyStopBanner } from "./assistant/status";
import { openAssistant } from "./assistant/store";
import { IssuesDrawer, IssuesIcon, issuesText, useIssues } from "./issues";
import { SECTION_BAR, SectionTabs } from "./section-tabs";
import { UserMenu, useMe } from "./user-menu";
import { Select } from "@/components/select";

// "g <key>" for every page that has one, four to a row.
const KEYED = PAGES.filter((p) => p.key);
const GOTO: [string, string][] = Array.from({ length: Math.ceil(KEYED.length / 4) }, (_, i) => KEYED.slice(i * 4, i * 4 + 4)).map((g) => [
  g.map((n) => `g ${n.key}`).join(" · "),
  g.map((n) => (n.label === "CI" ? n.label : n.label.toLowerCase())).join(" · "),
]);
const SHORTCUTS: [string, string][] = [
  ["⌘ K", "jump to anything"],
  ["?", "this help"],
  ...GOTO,
  ["/", "focus log search"],
  ["[", "collapse / expand the sidebar"],
  ["Esc", "close panel or dialog"],
];

function Shortcuts({ onClose }: { onClose(): void }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => (e.key === "Escape" || e.key === "?") && onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  return (
    <Modal onClose={onClose} z="z-[85]" aria-label="Keyboard shortcuts" className="p-5 sm:max-w-md">
      <div className="mb-3 flex items-center gap-2.5">
        <Keyboard className="size-4 text-fg-3" />
        <span className="font-display text-2xl leading-none">Shortcuts</span>
      </div>
      <table className="w-full text-[14px]">
        <tbody>
          {SHORTCUTS.map(([k, d]) => (
            <tr key={k} className="border-t border-line">
              <td className="py-2.5 pr-3 font-mono text-xs text-fg">{k}</td>
              <td className="py-2.5 text-fg-2">{d}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Modal>
  );
}

// Unknown (no dot) unless the overview has its lists: useOverview rejects other shapes, this keeps the shell safe regardless.
const worst = (o?: EnvOverview): State | undefined =>
  o && Array.isArray(o.services) && Array.isArray(o.infra) ? [...o.services, ...o.infra].reduce<State>((w, r) => (STATE_RANK[r.state] < STATE_RANK[w] ? r.state : w), "UP") : undefined;

type EnvOpt = { value: EnvName; label: string; prot: boolean; region: string; w?: State; why?: string };

// The selected env's state (F48, R21): from its overview while a page keeps that fresh (never a request of the
// shell's own); otherwise — no overview, or one left behind by a page that no longer polls it — the sampler's state
// from /api/envs, UNKNOWN when that is stale.
function useEnvStates(env: EnvName, envs: EnvListItem[]) {
  const cached = useCachedOverview(env).data;
  const received = loadedAt(overviewKey(env));
  const now = useClockAt((n) => (cached ? effectiveOverview(cached, n, received).next : undefined));
  const eff = cached && cached.env === env && now ? effectiveOverview(cached, now, received) : undefined;
  const live = eff && eff.o === cached ? eff.o : undefined; // nothing in it stale
  const opts: EnvOpt[] = envs.map((e) => {
    if (e.id === env && live) return { value: e.id, label: e.label, prot: e.protected, region: e.region, w: worst(live) };
    if (e.stale) return { value: e.id, label: e.label, prot: e.protected, region: e.region, w: "UNKNOWN", why: e.staleReason ?? "not sampled recently" };
    return { value: e.id, label: e.label, prot: e.protected, region: e.region, w: e.worst };
  });
  return { opts, current: opts.find((o) => o.value === env) };
}

// One region filter for the whole shell (header selector, env switcher, phone menu). Every useRegionFilter() follows
// a change made anywhere (REGION_EVENT, history); the shell also re-reads it when the page changes, whose URL may
// carry another ?region= (the map and resources pages have their own selector).
type ShellRegion = { region: RegionFilter; setRegion(r: RegionFilter): void; regions: string[]; multi: boolean };
function useShellRegion(path: string): ShellRegion {
  const { region: initial, setRegion, regions, multi } = useRegionFilter();
  const [picked, setPicked] = useState<RegionFilter | null>(null);
  const list = regions.join(",");
  useEffect(() => {
    // Browser-only inputs (URL, localStorage): read after hydration and on every page change.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPicked(readRegionFilter(list ? list.split(",") : []));
  }, [list, path]);
  useEffect(() => {
    // A change made anywhere: useRegionFilter has re-read it, so its value wins until the next page change.
    const follow = () => setPicked(null);
    window.addEventListener(REGION_EVENT, follow);
    window.addEventListener("popstate", follow);
    return () => {
      window.removeEventListener(REGION_EVENT, follow);
      window.removeEventListener("popstate", follow);
    };
  }, []);
  const choose = useCallback((r: RegionFilter) => setRegion(r), [setRegion]); // announces it: every instance follows
  return { region: multi ? (picked ?? initial) : "all", setRegion: choose, regions, multi };
}

function EnvSwitch({ opts, loaded, rf }: { opts: EnvOpt[]; loaded: boolean; rf: ShellRegion }) {
  const { env, setEnv } = useEnv();
  const { region, multi } = rf;
  const home = useRegions().data?.home;
  if (!opts.length) return loaded ? null : <div className="skeleton h-8 w-44 rounded-lg" aria-label="Discovering environments" />;
  // With a region chosen, only its environments (and the selected one, wherever it is).
  const shown = multi && region !== "all" ? opts.filter((o) => o.region === region || o.value === env) : opts;
  const groups = multi ? groupByRegion(shown, home) : [{ region: "", items: shown }];
  // One click each while they fit beside the rest of the header; a menu on narrow screens, and for more than four.
  const [tabs, menu] = shown.length > 4 ? ["hidden", ""] : shown.length > 2 ? ["hidden xl:inline-flex", "xl:hidden"] : ["hidden lg:inline-flex", "lg:hidden"];
  return (
    <>
      <EnvTabs groups={groups} env={env} setEnv={setEnv} className={tabs} />
      <EnvSelect groups={groups} opts={opts} env={env} setEnv={setEnv} className={menu} />
    </>
  );
}

const EnvDot = ({ o }: { o: EnvOpt }) =>
  o.w ? (
    <span title={o.why ? `${STATE[o.w].label}: ${o.why}` : STATE[o.w].label} className="inline-flex">
      <StateDot state={o.w} className="!size-1.5" />
    </span>
  ) : (
    <span className="size-1.5 flex-none rounded-full bg-line-strong" />
  );

type Group = { region: string; items: EnvOpt[] };

// A segmented row; it scrolls sideways if long names still don't fit. With several regions, each region's environments sit
// together behind a region badge.
function EnvTabs({ groups, env, setEnv, className }: { groups: Group[]; env: EnvName; setEnv(e: EnvName): void; className: string }) {
  const ref = useEdgeFade<HTMLDivElement>();
  return (
    <div ref={ref} role="tablist" aria-label="Environment" className={cx("edge-fade no-scrollbar relative isolate min-w-0 items-center overflow-x-auto rounded-[11px] border border-line bg-panel-2 p-0.5", className)}>
      {groups.map((g, gi) => (
        <span key={g.region || "all"} role="presentation" className={cx("flex flex-none items-center", gi > 0 && "ml-1 border-l border-line pl-1")}>
          {g.region && <RegionBadge region={g.region} className="mx-1 border-transparent" />}
          {g.items.map((o) => {
            const active = env === o.value;
            return (
              <button key={o.value} role="tab" aria-selected={active} onClick={() => setEnv(o.value)} className={cx("group relative flex-none rounded-lg px-3 py-1.5 text-[14px] font-medium transition-colors duration-200", active ? "text-fg" : "text-fg-3 hover:text-fg-2")}>
                {/* The selected environment carries the accent hairline. */}
                {active && <motion.span layoutId="env-pill" className="absolute inset-0 -z-10 rounded-lg border border-accent/45 bg-panel shadow-card dark:bg-panel-3" transition={spring} />}
                <span className="press-content flex items-center gap-2 whitespace-nowrap">
                  <EnvDot o={o} />
                  {o.label}
                  {o.prot && <Lock className="size-3 text-fg-3" aria-label="protected" />}
                </span>
              </button>
            );
          })}
        </span>
      ))}
    </div>
  );
}

// A compact pill that opens a menu of the environments (a bottom sheet on phones).
function EnvSelect({ groups, opts, env, setEnv, className }: { groups: Group[]; opts: EnvOpt[]; env: EnvName; setEnv(e: EnvName): void; className: string }) {
  const cur = opts.find((o) => o.value === env) ?? opts[0];
  // The region filter applies here too: one region chosen = its environments only (plus the selected one).
  const options = groups.flatMap((g) =>
    g.items.map((o) => ({ value: o.value, label: o.label, hint: o.prot ? "protected" : undefined, icon: <EnvDot o={o} />, group: groups.length > 1 ? regionLabel(g.region) : undefined })),
  );
  return (
    <Select aria-label="Environment" value={env} onChange={setEnv} options={options} className={cx("flex h-9 min-w-0 items-center gap-2 rounded-lg border border-accent/45 bg-panel-2 pl-3 pr-2 text-[14px] font-medium", className)}>
      {(open) => (
        <>
          <EnvDot o={cur} />
          <span className="truncate">{cur.label}</span>
          {cur.prot && <Lock className="size-3 flex-none text-fg-3 max-[400px]:hidden" />}
          <ChevronDown className={cx("size-3.5 flex-none text-fg-3 transition-transform duration-200", open && "rotate-180")} />
        </>
      )}
    </Select>
  );
}

// The region filter (only with more than one region). Choosing a region that doesn't hold the selected environment
// moves to that region's first one, so the page never shows an environment outside the filter.
function RegionSelect({ rf, className }: { rf: ShellRegion; className?: string }) {
  const { region, setRegion, regions, multi } = rf;
  const { env, setEnv } = useEnv();
  const envs = useEnvList().data ?? [];
  if (!multi) return null;
  const choose = (r: string) => {
    setRegion(r);
    const cur = envs.find((e) => e.id === env);
    if (r !== "all" && cur && cur.region !== r) {
      const first = envs.find((e) => e.region === r);
      if (first) setEnv(first.id);
    }
  };
  return (
    <Select
      title={`Region: ${regionLabel(region)}`}
      aria-label="Region"
      value={region}
      onChange={choose}
      options={[{ value: "all", label: "All regions" }, ...regions.map((r) => ({ value: r, label: regionLabel(r) }))]}
      className={cx("flex h-8 flex-none items-center gap-1.5 rounded-lg border border-line px-2.5 text-xs font-medium text-fg-2 hover:border-line-strong pointer-coarse:h-10", className)}
    >
      {(open) => (
        <>
          <Globe className="size-3.5 flex-none text-fg-3" strokeWidth={1.75} />
          <span className="max-w-[9rem] truncate">{region === "all" ? "All regions" : region}</span>
          <ChevronDown className={cx("size-3 flex-none text-fg-3 transition-transform duration-200", open && "rotate-180")} />
        </>
      )}
    </Select>
  );
}

// "Read-only AWS access" (F06): the console's AWS identity can change nothing, so every action is disabled.
function ReadOnlyBadge({ className }: { className?: string }) {
  const cap = useCapability();
  if (!cap?.readOnly) return null;
  return (
    <Link
      href="/settings/permissions"
      title={cap.note ?? "The console's AWS identity can't change ECS services: actions are disabled. Settings → AWS permissions shows what is missing."}
      className={cx("press flex h-8 flex-none items-center gap-1.5 rounded-lg border border-degraded/30 px-2.5 text-xs font-medium text-degraded hover:bg-degraded/8 pointer-coarse:h-10", className)}
    >
      <ShieldOff className="size-3.5" strokeWidth={1.75} />
      <span className="hidden lg:inline">Read-only AWS access</span>
      <span className="sr-only lg:hidden">Read-only AWS access</span>
    </Link>
  );
}

// "Save this view" (the palette names it and posts it): only once the saved-items API exists.
const saveView = () => window.dispatchEvent(new Event("console:save-view"));

// Sidebar width preference (per browser). Collapsed = 64px icon rail.
function subscribeSidebar(cb: () => void) {
  window.addEventListener("console:sidebar", cb);
  return () => window.removeEventListener("console:sidebar", cb);
}
function readSidebar() {
  try {
    return localStorage.getItem("console.sidebar") === "collapsed";
  } catch {
    return false;
  }
}
function setSidebar(v: boolean | ((c: boolean) => boolean)) {
  const next = typeof v === "function" ? v(readSidebar()) : v;
  try {
    localStorage.setItem("console.sidebar", next ? "collapsed" : "open");
  } catch {
    /* storage blocked */
  }
  window.dispatchEvent(new Event("console:sidebar"));
}
export function useSidebar() {
  return [useSyncExternalStore(subscribeSidebar, readSidebar, () => false), setSidebar] as const;
}

// Phones: the sidebar is hidden, so the same links (and the account menu) live in a sheet behind a header button.
function MobileNav({ onClose, onKeys, subtitle, canSave, rf }: { onClose(): void; onKeys(): void; subtitle: string; canSave: boolean; rf: ShellRegion }) {
  const path = useShownPath();
  const menu = menuFor(useMe().data?.perms, path);
  const page = pageOf(path);
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  return (
    <Sheet onClose={onClose} side="left" as="aside" z="z-[70]" aria-label="Navigation" className="flex h-full w-[min(320px,86vw)] flex-col overflow-y-auto overscroll-contain rounded-r-2xl border-r border-line bg-panel px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-[max(0.75rem,env(safe-area-inset-top))] shadow-float">
      <div className="mb-4 flex items-center justify-between pl-2">
        <Brand subtitle={subtitle} />
        <IconButton label="Close menu" onClick={onClose}><X className="size-4" /></IconButton>
      </div>
      <nav className="space-y-0.5">
        {menu.map((n, i) => {
          const active = n === entryOf(path);
          return (
            <Link
              key={n.label}
              href={n.pages[0].href}
              onClick={onClose}
              aria-current={active ? "page" : undefined}
              style={n.foot && !menu[i - 1]?.foot ? { marginTop: 16 } : undefined}
              className={cx("press flex h-11 items-center gap-3 rounded-xl px-3 text-[16px] font-medium", active ? "bg-panel-3 text-fg" : "text-fg-2 hover:bg-panel-2")}
            >
              <n.icon className={cx("size-[18px]", active ? "text-fg" : "text-fg-3")} strokeWidth={1.75} /> {n.label}
              {n.label === "Automation" && <ApprovalsBadge />}
            </Link>
          );
        })}
      </nav>
      <div className="mt-auto space-y-2 border-t border-line pt-3">
        {(page?.env || page?.regions) && <RegionSelect rf={rf} className="w-full justify-start" />}
        {canSave && (
          <button
            onClick={() => {
              onClose();
              setTimeout(saveView, 60);
            }}
            className="press flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2.5 text-[15px] font-medium text-fg-2 hover:bg-panel-2"
          >
            <Bookmark className="size-4" /> Save this view
          </button>
        )}
        <UserMenu collapsed={false} onKeys={() => { onClose(); onKeys(); }} />
      </div>
    </Sheet>
  );
}

// The mark and wordmark. The subtitle names where the console is pointed (cloud and region), never a company.
function Brand({ subtitle, collapsed }: { subtitle: string; collapsed?: boolean }) {
  return (
    <span className="flex min-w-0 items-center gap-2.5">
      <LogoMark />
      {!collapsed && (
        <span className="fade-in min-w-0 leading-tight">
          <span className="block whitespace-nowrap text-[14px] font-semibold tracking-[-0.01em]">Deployment Console</span>
          <span className="block truncate font-mono text-[11.5px] text-fg-3">{subtitle}</span>
        </span>
      )}
    </span>
  );
}

// document.title for client pages (F43): "<page> · Deployment Console". Pages that set their own title (the docs'
// metadata, a dashboard's name) keep it: only the default or a title this effect set is replaced.
const TITLE = "Deployment Console";
function useDocumentTitle(path: string) {
  const last = useRef<string | null>(null);
  useEffect(() => {
    if (path.startsWith("/docs")) return;
    const label = pageOf(path)?.label;
    if (!label) return;
    const next = `${label} · ${TITLE}`;
    const apply = () => {
      const t = document.title;
      if (t === next || !(t === TITLE || t === "" || t === last.current)) return;
      document.title = next;
      last.current = next;
    };
    apply();
    // Next writes the layout's title after navigation; put the page's back when it does.
    const mo = new MutationObserver(apply);
    mo.observe(document.head, { childList: true, subtree: true, characterData: true });
    return () => mo.disconnect();
  }, [path]);
}

export function Shell({ children }: { children: ReactNode }) {
  const path = useShownPath();
  const { env, setEnv, missing, dismissMissing } = useEnv();
  const envList = useEnvList().data;
  const envs = envList ?? [];
  const envsLoaded = Array.isArray(envList);
  const me = useMe().data;
  // Every write from this page carries the AWS connection it loaded with (src/lib/client/connection.ts).
  useEffect(() => installConnectionHeader(), []);
  useEffect(() => pinPageConnection(me?.connection), [me?.connection]);
  const { opts, current } = useEnvStates(env, envs);
  const w = current?.w;
  const { issues, broken, status: issuesState, problem: issuesProblem, checked: issuesChecked } = useIssues();
  const issuesLabel = issuesText(issuesState, broken, issues.length);
  const canSave = Array.isArray(useSavedViews().data);
  const page = pageOf(path);
  const entry = entryOf(path);
  const menu = menuFor(me?.perms, path);
  const [showIssues, setShowIssues] = useState(false);
  const [showKeys, setShowKeys] = useState(false);
  const [collapsed, setCollapsed] = useSidebar();
  const [mobileNav, setMobileNav] = useState(false);
  const router = useLeavingRouter();
  const info = envs.find((e) => e.id === env);
  const back = envs.find((e) => e.id === missing); // the missing environment, once it is there again
  const subtitle = info?.region ? `AWS · ${info.region}` : "AWS";
  const rf = useShellRegion(path);
  useDocumentTitle(path);

  // "?" opens help; "g" then a letter jumps to a page — "g i" asks the assistant (the drawer) instead.
  useEffect(() => {
    let g = 0;
    const k = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if ((t && typeof t.closest === "function" && t.closest("input, textarea, select, [contenteditable]")) || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "?") setShowKeys((s) => !s);
      else if (e.key === "[") setSidebar((c) => !c);
      else if (e.key === "g" && !(Date.now() - g < 900)) g = Date.now();
      else if (Date.now() - g < 900) {
        const n = KEYED.find((x) => x.key === e.key);
        if (n?.href === "/assistant") openAssistant();
        else if (n) router.push(n.href);
        g = 0;
      }
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [router]);
  useEffect(() => {
    const open = () => setShowIssues(true);
    window.addEventListener("console:issues", open); // the Overview's strip, for the issues it has no room for
    return () => window.removeEventListener("console:issues", open);
  }, []);

  return (
    <div className="relative flex min-h-screen">
      <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-[100] focus:rounded-lg focus:border focus:border-line focus:bg-panel focus:px-3 focus:py-2 focus:text-[14px] focus:font-medium focus:text-fg focus:shadow-float">
        Skip to content
      </a>
      <aside
        className={cx(
          "sticky top-0 hidden h-screen flex-none flex-col border-r border-line bg-bg py-4 transition-[width,padding] duration-300 ease-smooth md:flex",
          collapsed ? "w-16 px-2" : "w-[232px] px-3",
        )}
      >
        <Link href="/" className={cx("mb-6 flex items-center", collapsed ? "justify-center" : "px-2")} title="Deployment Console">
          <Brand subtitle={subtitle} collapsed={collapsed} />
        </Link>
        {/* Scrolls on short screens (scrollbar hidden): the faded bottom edge says there's more, and the padding keeps the
            last item clear of the fade when everything fits. */}
        <nav className="min-h-0 space-y-px overflow-y-auto pb-5 no-scrollbar [mask-image:linear-gradient(to_bottom,black_calc(100%-1.25rem),transparent)]">
          {menu.map((n, i) => {
            const active = n === entry;
            return (
              <Link
                key={n.label}
                href={n.pages[0].href}
                aria-current={active ? "page" : undefined}
                style={n.foot && !menu[i - 1]?.foot ? { marginTop: 16 } : undefined}
                title={collapsed ? `${n.label} (g ${n.pages[0].key})` : undefined}
                className={cx("group relative flex h-8 items-center rounded-lg text-[14px] font-medium transition-colors duration-200", collapsed ? "px-0" : "px-2.5", active ? "text-fg" : "text-fg-3 hover:bg-panel-2 hover:text-fg-2")}
              >
                {active && <motion.span layoutId="nav-active" className="absolute inset-0 -z-10 rounded-lg bg-panel-3" transition={spring} />}
                {/* Content dips on press; the indicator stays full size so its slide lands cleanly. */}
                <span className={cx("press-content relative flex min-w-0 flex-1 items-center gap-2.5 [--press-scale:0.97]", collapsed && "justify-center")}>
                  <n.icon className="size-4 flex-none" strokeWidth={1.75} />
                  {!collapsed && <span className="fade-in overflow-hidden whitespace-nowrap">{n.label}</span>}
                  {n.label === "Overview" && w && w !== "UP" && <StateDot state={w} className={cx("!size-1.5", collapsed ? "absolute -top-0.5 right-2" : "ml-auto")} />}
                  {n.label === "Automation" && <ApprovalsBadge collapsed={collapsed} />}
                </span>
              </Link>
            );
          })}
        </nav>
        <div className={cx("mt-auto space-y-2 pt-3 text-[12px] text-fg-3", collapsed ? "px-0 text-center" : "px-1")}>
          {!collapsed && me?.source === "mock" && (
            <div className="mx-1 flex items-center gap-2 rounded-lg border border-dashed border-line-strong px-2.5 py-1.5">
              <span className="dot" data-anim="hatch" style={{ "--dot": "var(--text-3)" } as CSSProperties} />
              Mock data source
            </div>
          )}
          <UserMenu collapsed={collapsed} onKeys={() => setShowKeys(true)} />
          <div className={cx("flex items-center", collapsed ? "flex-col gap-2" : "justify-between gap-2 px-1.5")}>
            {!collapsed && <span className="min-w-0 font-mono text-[11px] [overflow-wrap:anywhere]">build {(process.env.NEXT_PUBLIC_VERSION ?? "dev").slice(0, 7)}</span>}
            <IconButton label={collapsed ? "Expand sidebar ( [ )" : "Collapse sidebar ( [ )"} onClick={() => setCollapsed(!collapsed)} className="size-7">
              {collapsed ? <PanelLeftOpen className="size-4" strokeWidth={1.75} /> : <PanelLeftClose className="size-4" strokeWidth={1.75} />}
            </IconButton>
          </div>
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-40 flex h-14 items-center gap-2 border-b border-line bg-[color-mix(in_srgb,var(--bg)_82%,transparent)] px-3 backdrop-blur-xl sm:gap-3 sm:px-6 max-sm:h-[calc(3.25rem+env(safe-area-inset-top))] max-sm:pt-[env(safe-area-inset-top)]">
          <IconButton label="Open menu" onClick={() => setMobileNav(true)} className="md:hidden"><Menu className="size-[18px]" strokeWidth={1.75} /></IconButton>
          {(page?.env || page?.regions) && <RegionSelect rf={rf} className="max-sm:hidden" />}
          {page?.env && <EnvSwitch opts={opts} loaded={envsLoaded} rf={rf} />}
          {page?.env && w && (
            <span className="hidden whitespace-nowrap text-xs text-fg-3 2xl:inline" title={current?.why}>
              {info?.label ?? env} is <span style={{ color: STATE[w].color }}>{STATE[w].label.toLowerCase()}</span>
            </span>
          )}
          <div className="ml-auto flex flex-none items-center gap-1 sm:gap-2">
            <ReadOnlyBadge />
            <button
              onClick={() => setShowIssues(true)}
              aria-label={issuesLabel}
              title={issuesProblem && `The last refresh failed: ${issuesProblem}`}
              className={cx(
                "press relative flex h-8 flex-none items-center gap-1.5 whitespace-nowrap rounded-lg border px-2.5 text-xs font-medium pointer-coarse:h-10 pointer-coarse:px-3",
                issuesState === "issues" ? "border-down/30 text-down hover:bg-down/8" : issuesState === "unknown" || issuesState === "partial" ? "border-degraded/30 text-degraded hover:bg-degraded/8" : "border-line text-fg-3 hover:text-fg-2",
              )}
            >
              <IssuesIcon status={issuesState} className="size-3.5" />
              {issuesState === "issues" && <span className="tabular-nums sm:hidden">{broken}</span>}
              <span className="hidden tabular-nums sm:inline">{issuesLabel}</span>
              {/* The oldest look behind the claim: the environments nobody has open are checked every few minutes. */}
              {issuesState === "clear" && <span className="hidden font-normal text-fg-3 xl:inline"><TimeAgo at={issuesChecked.oldest} /></span>}
            </button>
            <AskButton />
            <IconButton label="Jump to…" onClick={() => window.dispatchEvent(new Event("console:palette"))} className="sm:hidden"><Search className="size-[18px]" strokeWidth={1.75} /></IconButton>
            <button onClick={() => window.dispatchEvent(new Event("console:palette"))} className="press hidden h-8 flex-none items-center gap-2 whitespace-nowrap rounded-lg border border-line px-2.5 text-xs text-fg-3 hover:border-line-strong hover:text-fg-2 sm:flex">
              <Command className="size-3.5" strokeWidth={1.75} /> Jump to… <Kbd>⌘K</Kbd>
            </button>
          </div>
        </header>
        {missing && (
          <div role="status" className="flex items-start gap-2 border-b border-degraded/25 bg-degraded/8 px-4 py-2 text-[13.5px] text-fg-2 sm:px-6">
            <AlertTriangle className="mt-0.5 size-3.5 flex-none text-degraded" strokeWidth={1.75} />
            <p className="min-w-0 flex-1 leading-5 [overflow-wrap:anywhere]">
              Environment <b className="font-medium text-fg">‘{missing}’</b>{" "}
              {back ? (
                <>is available again. Showing {info?.label ?? env}. <button onClick={() => setEnv(back.id)} className="text-accent hover:underline">Show {back.label}</button></>
              ) : (
                <>isn&apos;t available (see <Link href="/settings/environments" className="text-accent hover:underline">Settings → Environments</Link>). Showing {info?.label ?? env}.</>
              )}
            </p>
            <IconButton label="Dismiss" onClick={dismissMissing} className="-my-1 size-7"><X className="size-3.5" /></IconButton>
          </div>
        )}
        {/* Read-only, for everyone, while the agents' emergency stop is on (the Automation page has its own, with the switch). */}
        {!path.startsWith("/automation") && <EmergencyStopBanner />}
        {/* Pages read their state from the query, which a prerendered page doesn't have: it waits here, inside the shell. */}
        <main id="main" tabIndex={-1} style={{ "--section-bar": entry?.tabs ? SECTION_BAR : "0px" } as CSSProperties} className="min-w-0 flex-1 outline-none">
          {entry?.tabs && <SectionTabs entry={entry} path={path} />}
          <Suspense>{children}</Suspense>
        </main>
      </div>
      <AnimatePresence>{showIssues && <IssuesDrawer onClose={() => setShowIssues(false)} />}</AnimatePresence>
      <AnimatePresence>{showKeys && <Shortcuts onClose={() => setShowKeys(false)} />}</AnimatePresence>
      <AnimatePresence>{mobileNav && <MobileNav subtitle={subtitle} canSave={canSave} rf={rf} onClose={() => setMobileNav(false)} onKeys={() => setShowKeys(true)} />}</AnimatePresence>
      <AssistantRoot />
    </div>
  );
}
