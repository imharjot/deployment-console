"use client";
// Escape closes the open line, and only that: not the panel or dialog the logs are shown in, and not while a menu or the time
// range is open over it.
import { useEffect, type RefObject } from "react";

export function useEscape(root: RefObject<HTMLElement | null>, on: boolean, close: () => void) {
  useEffect(() => {
    if (!on) return;
    const k = (e: KeyboardEvent) => {
      const el = root.current, at = e.target as Element | null;
      if (e.key !== "Escape" || e.defaultPrevented || !el) return;
      if (at !== document.body && !el.contains(at)) return; // another layer's key
      if (at?.matches("input, textarea") || el.querySelector('[aria-expanded="true"]')) return;
      e.preventDefault();
      e.stopPropagation();
      close();
    };
    window.addEventListener("keydown", k, true); // before the panel around it
    return () => window.removeEventListener("keydown", k, true);
  }, [root, on, close]);
}
