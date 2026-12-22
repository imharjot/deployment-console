// How the command palette finds things. Pure, so the ranking has tests.
export interface PaletteEntry {
  label: string;
  hint: string;
  env?: string; // the name of the environment it is in (or switches to)
  also?: string; // other words people type for it ("roll back"), never shown
  after?: 0 | 1 | 2; // 0 = somewhere to go; 1 = an action on a service; 2 = one that can't run now
}

const wordsOf = (s: string) => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

// How well one typed word fits: the start of the name or the environment's name in full, the start of a word in either,
// anywhere in the name, then the hint and the other words. -1 = not at all. The environment counts like the name because
// many resources are named after it ("acme-production-db"): they would push its services off the list.
function fit(word: string, label: string, env: string[], rest: string): number {
  if (label.startsWith(word) || env.includes(word)) return 0;
  if ([...env, ...wordsOf(label)].some((w) => w.startsWith(word))) return 1;
  if (label.includes(word)) return 2;
  return rest.includes(word) ? 3 : -1;
}

// The entries that contain every typed word, in any order ("production billing" = "billing production"): names that start
// with one of the words first (leaving out a word that names the environment), then the closest fit; equals keep the given
// order. Actions come after every place to go, so Enter never lands on Stop by accident. The cut to `limit` comes last: a
// good match far down the list is never lost to weak ones above it.
export function searchPalette<T extends PaletteEntry>(items: readonly T[], query: string, limit: number): T[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const hits: { i: T; after: number; start: number; score: number }[] = [];
  for (const i of items) {
    const label = i.label.toLowerCase();
    const rest = `${i.hint} ${i.also ?? ""}`.toLowerCase();
    const env = wordsOf(i.env ?? "");
    const fits = words.map((w) => fit(w, label, env, rest));
    const names = words.filter((w) => !env.includes(w));
    if (!fits.includes(-1)) hits.push({ i, after: i.after ?? 0, start: Number(names.length > 0 && !names.some((w) => label.startsWith(w))), score: fits.reduce((a, b) => a + b, 0) });
  }
  return hits.sort((a, b) => a.after - b.after || a.start - b.start || a.score - b.score).slice(0, limit).map((h) => h.i);
}
