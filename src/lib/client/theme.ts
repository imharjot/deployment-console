"use client";
// The light or dark theme of this browser: the saved choice, else what the device prefers. The settings page, the menu
// under the person's name and the palette all use this one hook.
import { useSyncExternalStore } from "react";

// Theme lives on <html data-theme> (set before paint); every useTheme() reads it, so all toggles stay in sync.
function subscribeTheme(cb: () => void) {
  const mo = new MutationObserver(cb);
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  return () => mo.disconnect();
}
// "system": no saved choice — the OS preference, read before paint (layout.tsx).
export type ThemeChoice = "light" | "dark" | "system";
function readThemeChoice(): ThemeChoice {
  try {
    const t = localStorage.getItem("console.theme");
    return t === "light" || t === "dark" ? t : "system";
  } catch {
    return "system";
  }
}
function subscribeThemeChoice(cb: () => void) {
  window.addEventListener("console:theme", cb);
  return () => window.removeEventListener("console:theme", cb);
}
export function useTheme() {
  const theme = useSyncExternalStore(subscribeTheme, () => (document.documentElement.dataset.theme === "light" ? "light" : "dark"), () => "dark" as const);
  const choice = useSyncExternalStore(subscribeThemeChoice, readThemeChoice, () => "system" as const);
  const set = (c: ThemeChoice) => {
    const next = c === "system" ? (matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark") : c;
    const apply = () => {
      document.documentElement.dataset.theme = next;
      try {
        if (c === "system") localStorage.removeItem("console.theme");
        else localStorage.setItem("console.theme", c);
      } catch {
        /* storage blocked */
      }
      window.dispatchEvent(new Event("console:theme"));
    };
    // Crossfade the whole page between themes instead of snapping every colour at once.
    if (next !== theme && document.startViewTransition && document.documentElement.dataset.perf !== "lite") document.startViewTransition(apply);
    else apply();
  };
  const toggle = () => set(theme === "dark" ? "light" : "dark");
  return { theme, choice, set, toggle };
}
