// The colour rules of globals.css, computed rather than judged by eye, in both themes: text passes WCAG AA on every
// surface, links can't be mistaken for a state, and only state colours are green, amber or red.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const css = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");
const block = (selector: string) => {
  const from = css.indexOf(`${selector} {`);
  return Object.fromEntries([...css.slice(from, css.indexOf("\n}", from)).matchAll(/--([\w-]+):\s*(#[0-9a-f]{6}|rgba\([^)]+\))/g)].map((m) => [m[1], m[2]]));
};
const light = block(":root");
const THEMES = { light, dark: { ...light, ...block('[data-theme="dark"]') } } as Record<string, Record<string, string>>;
const SURFACES = ["bg", "panel", "panel-2", "panel-3"];
const STATES = ["up", "degraded", "down"];

type Rgb = [number, number, number];
const rgb = (hex: string): Rgb => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as Rgb;
// A translucent tint as it shows on a surface.
const over = (rgba: string, base: Rgb): Rgb => {
  const [r, g, b, a] = rgba.slice(5, -1).split(",").map(Number);
  return [r, g, b].map((v, i) => v * a + base[i] * (1 - a)) as Rgb;
};
const lin = (v: number) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4);
const lum = (c: Rgb) => 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);
const contrast = (a: Rgb, b: Rgb) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);
// Hue in degrees and how colourful it is (0 = grey).
const hueOf = (c: Rgb): { h: number; s: number } => {
  const max = Math.max(...c), min = Math.min(...c), d = max - min;
  if (!d) return { h: 0, s: 0 };
  const h = max === c[0] ? (c[1] - c[2]) / d : max === c[1] ? 2 + (c[2] - c[0]) / d : 4 + (c[0] - c[1]) / d;
  return { h: (h * 60 + 360) % 360, s: d / 255 };
};

for (const [name, t] of Object.entries(THEMES)) {
  const least = (fgs: string[], bgs: string[]) => {
    for (const fg of fgs)
      for (const bg of bgs) {
        const c = contrast(rgb(t[fg]), rgb(t[bg]));
        assert.ok(c >= 4.5, `--${fg} on --${bg}: ${c.toFixed(2)}`);
        if (process.env.SHOW) console.log(name, fg, bg, c.toFixed(2));
      }
  };

  test(`${name}: every text colour passes AA on every surface`, () => {
    least(["text", "text-2", "text-3", "accent", ...STATES, "deploying", "stopped", "boxstopped", "unknown"], SURFACES);
    least(["primary-fg"], ["primary", "primary-hover"]);
    least(["accent-fg"], ["accent"]);
    for (const bg of ["bg", "panel"]) {
      const c = contrast(rgb(t.accent), over(t["accent-soft"], rgb(t[bg])));
      assert.ok(c >= 4.5, `--accent on its own tint over --${bg}: ${c.toFixed(2)}`);
    }
  });

  test(`${name}: a link never looks like a state`, () => {
    for (const s of STATES) {
      const d = Math.abs(hueOf(rgb(t.accent)).h - hueOf(rgb(t[s])).h);
      assert.ok(Math.min(d, 360 - d) >= 60, `--accent is ${Math.round(Math.min(d, 360 - d))} degrees from --${s}`);
    }
  });

  test(`${name}: identity and series colours leave green, amber and red to the states, at 3:1 or more`, () => {
    const others = Object.keys(t).filter((k) => /^(hue|series)-/.test(k));
    assert.ok(others.length >= 16);
    for (const k of others) {
      const { h, s } = hueOf(rgb(t[k]));
      assert.ok(s < 0.12 || (h >= 180 && h <= 335), `--${k} (${t[k]}) has hue ${Math.round(h)}`);
      const c = contrast(rgb(t[k]), rgb(t.panel));
      assert.ok(c >= 3, `--${k} on --panel: ${c.toFixed(2)}`);
    }
  });
}
