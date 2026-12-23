// Page frame shared by every console page: one centred column, 16px gutters on phones and 24px from `sm`,
// and a one-line header whose actions drop under the title only when there is no room beside it.
// Plain functions (no "use client") so server layouts such as /docs can use them too.
import { clsx } from "clsx";
import type { ReactNode } from "react";
import { InfoTip } from "@/components/ui";

const WIDTH = { narrow: "max-w-[900px]", default: "max-w-[1200px]", wide: "max-w-[1400px]" } as const;

// Wide by default: pages are centred, so one width for all of them keeps the left edge still as you move between pages.
export function Page({ width = "wide", className, children }: { width?: keyof typeof WIDTH; className?: string; children: ReactNode }) {
  return <div className={clsx("mx-auto w-full space-y-5 px-4 pb-12 pt-4 sm:px-6 sm:pt-5", WIDTH[width], className)}>{children}</div>;
}

// The size of every page's title: small enough to share a row with the page's controls.
export const PAGE_TITLE = "text-[20px] leading-7 sm:text-[22px]";

// `description` says what the page is, behind an info tip, so the data starts at the top; empty states carry their own
// hints. `status` is live information about the page (a headline, a scope), always visible beside the title.
export function PageHeader({ title, description, status, actions }: { title: ReactNode; description?: ReactNode; status?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="flex min-h-9 flex-wrap items-center justify-between gap-x-6 gap-y-3">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        <div className="flex min-w-0 items-center gap-1">
          <h1 className={clsx("min-w-0 [overflow-wrap:anywhere]", PAGE_TITLE)}>{title}</h1>
          {description && <InfoTip text={description} />}
        </div>
        {status && <div className="text-[13.5px] text-fg-3">{status}</div>}
      </div>
      {actions && <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}

// `top-*` for sticky elements that sit just under the shell's header (shorter on phones, plus the notch inset).
export const BELOW_HEADER = "top-[calc(3.25rem+env(safe-area-inset-top))] sm:top-14";

// Grows a small text link's hit area to 40px+ on touch screens without moving anything around it.
export const TAP = "pointer-coarse:-my-3 pointer-coarse:py-3";

// Section label used above groups of cards and charts.
export function SectionTitle({ children, className }: { children: ReactNode; className?: string }) {
  return <h2 className={clsx("eyebrow", className)}>{children}</h2>;
}
