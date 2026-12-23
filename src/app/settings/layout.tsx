"use client";
import { Lock } from "lucide-react";
import { motion } from "motion/react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { spring } from "@/components/motion";
import { InfoTip, cx, useEdgeFade } from "@/components/ui";
import { useMe } from "@/components/user-menu";
import { PAGE_TITLE, Page } from "../_components/page-frame";
import { SETTINGS_GROUPS, lockedFor, sectionOf } from "./sections";

// Settings: grouped side navigation on wide screens (sticky under the header), a scrolling row of pills on narrow
// ones, and one header per section drawn from sections.ts. Each section is its own route; pages enforce their role.
export default function SettingsLayout({ children }: { children: ReactNode }) {
  const path = usePathname() ?? "/settings";
  const active = sectionOf(path);
  const role = useMe().data?.user.role;
  const pills = useEdgeFade<HTMLElement>(path); // re-centres the active pill on every section change
  return (
    <Page width="wide">
      <div className="lg:grid lg:grid-cols-[236px_minmax(0,1fr)] lg:gap-10">
        <aside className="lg:sticky lg:top-20 lg:self-start">
          <h1 className={PAGE_TITLE}>Settings</h1>

          {/* Wide: grouped list. */}
          <nav aria-label="Settings sections" className="mt-4 hidden space-y-5 lg:block">
            {SETTINGS_GROUPS.map((g) => (
              <div key={g.label}>
                <div className="eyebrow mb-1.5 px-3">{g.label}</div>
                <ul className="space-y-0.5">
                  {g.items.map((s) => {
                    const on = s === active;
                    const locked = lockedFor(s, role);
                    return (
                      <li key={s.href}>
                        <Link
                          href={s.href}
                          aria-current={on ? "page" : undefined}
                          className={cx(
                            "press relative flex h-9 items-center gap-2.5 rounded-lg px-3 text-[14px] font-medium transition-colors duration-200",
                            on ? "text-fg" : "text-fg-2 hover:bg-panel-2 hover:text-fg",
                          )}
                        >
                          {on && <motion.span layoutId="settings-nav" className="absolute inset-0 -z-10 rounded-lg border border-line bg-panel shadow-card" transition={spring} />}
                          <s.icon className={cx("size-4 flex-none", !on && "text-fg-3")} />
                          <span className="truncate">{s.label}</span>
                          {locked && <Lock className="ml-auto size-3.5 flex-none text-fg-3" aria-label={`${s.role}s only`} />}
                        </Link>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </nav>

          {/* Narrow: one scrolling row, fading the edge with more to show. */}
          <nav ref={pills} aria-label="Settings sections" className="edge-fade no-scrollbar relative -mx-4 mt-3 flex gap-1.5 overflow-x-auto overscroll-x-contain px-4 sm:-mx-6 sm:px-6 lg:hidden">
            {SETTINGS_GROUPS.flatMap((g) => g.items).map((s) => {
              const on = s === active;
              return (
                <Link
                  key={s.href}
                  href={s.href}
                  aria-current={on ? "page" : undefined}
                  className={cx(
                    "press relative flex h-9 flex-none items-center gap-1.5 whitespace-nowrap rounded-full border px-3.5 text-[14px] font-medium transition-colors duration-200 pointer-coarse:h-10",
                    on ? "border-transparent text-fg" : "border-line text-fg-2 hover:text-fg",
                  )}
                >
                  {on && <motion.span layoutId="settings-pill" className="absolute inset-0 -z-10 rounded-full border border-accent/40 bg-panel-2" transition={spring} />}
                  <s.icon className="size-3.5" />
                  {s.label}
                </Link>
              );
            })}
          </nav>
        </aside>

        <div className="mt-5 min-w-0 lg:mt-0">
          {active && active.href !== "/settings" && (
            <h2 className={cx("mb-4 flex items-center gap-1 font-display", PAGE_TITLE)}>
              {active.label}
              <InfoTip text={active.description} label="About this section" />
            </h2>
          )}
          {children}
        </div>
      </div>
    </Page>
  );
}
