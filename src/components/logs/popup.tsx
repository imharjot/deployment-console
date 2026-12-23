"use client";
// The small panels that drop from a button of the log toolbar (services, saved queries, export): one way to open and close.
import { AnimatePresence, motion } from "motion/react";
import { useEffect, useRef, type ReactNode } from "react";
import { popover } from "../motion";
import { cx } from "../ui";

// A press outside or Escape closes it; Escape gives the focus back to the button.
export function Popup({ open, onClose, trigger, children, className, panelClassName, label }: {
  open: boolean; onClose(): void; trigger: ReactNode; children: ReactNode; className?: string; panelClassName?: string; label: string;
}) {
  const wrap = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => !wrap.current?.contains(e.target as Node) && onClose();
    const esc = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault(); // this layer only: not the panel or the open line around it
      onClose();
      wrap.current?.querySelector<HTMLElement>("[aria-expanded]")?.focus();
    };
    window.addEventListener("pointerdown", away);
    window.addEventListener("keydown", esc, true);
    return () => {
      window.removeEventListener("pointerdown", away);
      window.removeEventListener("keydown", esc, true);
    };
  }, [open, onClose]);
  return (
    <div ref={wrap} className={cx("relative", className)}>
      {trigger}
      <AnimatePresence>
        {open && (
          <motion.div {...popover} role="group" aria-label={label} className={cx("absolute top-[calc(100%+6px)] z-40 max-h-[min(70dvh,560px)] overflow-y-auto overscroll-contain rounded-xl border border-line bg-panel shadow-float", panelClassName)}>
            {children}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
