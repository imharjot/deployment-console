"use client";
// The tabs above the pages of one section (Changes: Timeline, Releases, CI, Audit). They are links to pages of their own,
// so every address, bookmark and shortcut stays what it was.
import { motion } from "motion/react";
import Link from "next/link";
import { pageOf, type NavEntry } from "@/lib/nav";
import { spring } from "./motion";
import { cx, useEdgeFade } from "./ui";

// 40 px and a hairline. Pages that fill the window take it off their height (--section-bar, set by the shell).
export const SECTION_BAR = "41px";

export function SectionTabs({ entry, path }: { entry: NavEntry; path: string }) {
  const here = pageOf(path);
  const ref = useEdgeFade<HTMLElement>(path);
  return (
    <nav
      ref={ref}
      aria-label={entry.label}
      className="edge-fade no-scrollbar flex h-[41px] flex-none items-stretch gap-1 overflow-x-auto overscroll-x-contain border-b border-line px-2 sm:px-4"
    >
      {entry.pages.map((p) => {
        const active = p === here;
        return (
          <Link
            key={p.href}
            href={p.href}
            aria-current={active ? "page" : undefined}
            title={p.key && `g ${p.key}`}
            className={cx(
              "relative flex flex-none items-center rounded-md px-2.5 text-[14px] font-medium transition-colors duration-200",
              "focus-visible:outline-offset-[-2px]", active ? "text-fg" : "text-fg-3 hover:text-fg-2",
            )}
          >
            {p.tab ?? p.label}
            {active && <motion.span layoutId="section-tab" className="absolute inset-x-2.5 bottom-0 h-0.5 rounded-full bg-accent" transition={spring} />}
          </Link>
        );
      })}
    </nav>
  );
}
