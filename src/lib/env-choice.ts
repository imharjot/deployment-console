// Which environment a page shows: the URL decides, then what this tab already shows, then the last choice, then the
// first environment. Pure (src/lib/client/env.tsx renders with it), so every way of moving between pages is tested here.

// Pages whose ?env= is a filter of their own (it can say "all", "shared" or a name discovery doesn't know). The console's
// environment neither follows it there nor writes it.
export const ownEnvFilter = (path: string) => /^\/(map|resources|notes|audit)(\/|$)/.test(path);

// The ?env= that names the console's environment on this page; null = none (absent, empty, or the page's own filter).
export const envParam = (path: string, search: { get(k: string): string | null }): string | null => (ownEnvFilter(path) ? null : search.get("env") || null);

export interface EnvChoice {
  env: string; // "" until the environments are known
  url: string | null; // the last ?env= acted on: it is applied once, so a later choice in the header isn't undone by it
  missing?: string; // an environment that isn't there (asked for by ?env=, or gone while it was shown): another one shows instead
}

// The choice after a render with this URL. Returns `c` itself when nothing changes. `saved` is read only when neither the
// URL nor the tab has an environment: links in the console often carry no ?env=, and asking the browser-wide choice on
// each of them would let a second tab switch this one.
export function chooseEnv(c: EnvChoice, url: string | null, known: readonly string[], saved: () => string | null): EnvChoice {
  if (!known.length) return c;
  const ok = (v: string | null): v is string => !!v && known.includes(v);
  const asked = url !== c.url;
  if (asked && ok(url)) return { env: url, url, ...(url === c.env && c.missing ? { missing: c.missing } : {}) };
  if (!asked && ok(c.env)) return c;
  // What isn't there: the environment the link asks for, else the one shown until now (its region stopped answering, or it
  // was renamed).
  const missing = asked && url ? url : ok(c.env) ? c.missing : c.env || c.missing;
  let env = c.env;
  if (!ok(env)) {
    const last = saved();
    env = ok(last) ? last : known[0];
  }
  return { env, url, ...(missing ? { missing } : {}) };
}
