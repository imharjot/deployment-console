// Every page of the console, once: its address, names, "g <key>" shortcut and place in the menu. The sidebar, the phone
// menu, the tabs above a group's pages, the palette, the shortcuts and their help, the tab title and the header's
// environment switch all read this table, so a page added here is everywhere, and none of them can drift apart.
import {
  Activity, BarChart3, BookOpen, Bot, CircleDollarSign, GitBranch, GitCompareArrows, History, LayoutDashboard, LayoutGrid, Network, ScrollText,
  Settings, Siren, Sparkles, StickyNote, Table2, TerminalSquare, type LucideIcon,
} from "lucide-react";
import type { HomeTarget } from "./dashboards.ts";
import type { Perm } from "./rbac.ts";

export interface NavPage {
  href: string;
  label: string; // the browser tab's title and the palette's name for it
  icon: LucideIcon;
  key?: string; // "g <key>" opens it
  tab?: string; // its name in the tabs above its group, when that is shorter
  find?: string; // a fuller name in the palette, so "promotion" finds Releases
  env?: true; // shows the one environment chosen in the header; other pages have a filter of their own, or none
  regions?: true; // shows only the region chosen in the header
}
export interface NavEntry {
  label: string;
  icon: LucideIcon;
  pages: [NavPage, ...NavPage[]]; // the entry opens the first
  tabs?: true; // the pages are tabs of one section
  foot?: true; // set apart, below the rest
  perm?: Perm; // only for people who can do this
}

// "/" opens the person's home page (a dashboard or the Incident view when they chose one); ?view=overview always opens
// the Overview, so the entry links there.
export const MENU: NavEntry[] = [
  {
    label: "Overview", icon: LayoutGrid,
    pages: [
      { href: "/?view=overview", label: "Overview", icon: LayoutGrid, key: "o", env: true },
      { href: "/dashboards", label: "Dashboards", icon: LayoutDashboard, key: "h", regions: true },
      { href: "/incident", label: "Incident view", icon: Siren, regions: true },
    ],
  },
  { label: "Logs", icon: TerminalSquare, pages: [{ href: "/logs", label: "Logs", icon: TerminalSquare, key: "l", env: true }] },
  { label: "Metrics", icon: BarChart3, pages: [{ href: "/metrics", label: "Metrics", icon: BarChart3, key: "m", env: true }] },
  {
    label: "Changes", icon: History, tabs: true,
    pages: [
      { href: "/activity", label: "Activity", tab: "Timeline", find: "Activity · timeline of changes", icon: Activity, key: "a", env: true },
      { href: "/releases", label: "Releases", find: "Releases · promotion chain", icon: GitCompareArrows, key: "r" },
      { href: "/ci", label: "CI", find: "CI runs", icon: GitBranch, key: "c", env: true },
      { href: "/audit", label: "Audit", find: "Audit log", icon: ScrollText, key: "u" },
    ],
  },
  {
    label: "Resources", icon: Table2, tabs: true,
    pages: [
      { href: "/resources", label: "Resources", tab: "Table", find: "Resources · every resource in a table", icon: Table2, key: "e" },
      { href: "/map", label: "Cloud map", tab: "Map", icon: Network, key: "g" },
      { href: "/notes", label: "Notes", icon: StickyNote, key: "n" },
    ],
  },
  { label: "Costs", icon: CircleDollarSign, pages: [{ href: "/costs", label: "Costs", icon: CircleDollarSign, key: "b" }] },
  {
    label: "Settings", icon: Settings, foot: true,
    pages: [{ href: "/settings", label: "Settings", find: "Settings · environments, users, integrations", icon: Settings, key: "s" }],
  },
  {
    // Below Settings: it comes a moment later, once the person's role is known, and moves nothing.
    label: "Automation", icon: Bot, foot: true, perm: "act",
    pages: [
      { href: "/automation", label: "Automation", icon: Bot, key: "t" },
      { href: "/assistant", label: "Assistant", icon: Sparkles, key: "i" }, // "g i" opens the assistant's drawer; the page is its history
    ],
  },
];

// In the menu under the person's name, not in the sidebar.
const DOCS: NavPage = { href: "/docs", label: "Docs", find: "Docs · connect AWS, roles, integrations", icon: BookOpen, key: "d" };

export const PAGES: NavPage[] = [...MENU.flatMap((e) => e.pages), DOCS];

const within = (path: string, page: NavPage) => {
  const at = page.href.split("?")[0];
  return at === "/" ? path === "/" : path === at || path.startsWith(`${at}/`);
};
export const pageOf = (path: string): NavPage | undefined => PAGES.find((p) => within(path, p));
export const entryOf = (path: string): NavEntry | undefined => MENU.find((e) => e.pages.some((p) => within(path, p)));

// The path of the page that is on screen: "/" is whatever home page the person chose (home, when it isn't the Overview),
// and takes that page's title and switches.
const HOME_PATH: Record<HomeTarget["kind"], string> = { overview: "/", incident: "/incident", dashboard: "/dashboards" };
export const pathShown = (path: string, home: HomeTarget["kind"] = "overview") => (path === "/" ? HOME_PATH[home] : path);

// The entries a person sees. One that needs a permission is left out until that is known, but never while they are on
// one of its pages: a link brought them there.
export const menuFor = (perms: readonly Perm[] | undefined, path: string): NavEntry[] =>
  MENU.filter((e) => !e.perm || perms?.includes(e.perm) || e === entryOf(path));
