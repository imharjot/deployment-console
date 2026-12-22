"use client";
// The filter: one box for Live and for a time range. In Live it filters while you type; over a range, where CloudWatch bills
// each search, only Enter or Search runs it: Escape puts the filter in use back. What can't be read is said under the box and leaves the last filter in place.
import { Bookmark, CornerDownLeft, Search, Star, Trash2, Users, X } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useState, type FormEvent, type ReactNode, type RefObject } from "react";
import { parseQuery } from "@/lib/logquery";
import { last, rangeLabel } from "@/lib/timerange";
import { Button, IconButton, cx } from "../ui";
import { Popup } from "./popup";
import { browserQueries, keepInBrowser, recentQueries, rememberQuery, useSavedQueries, type SavedLogQuery } from "./saved-queries";

const PRESETS: { label: string; q: string }[] = [
  { label: "Errors", q: "level:>=error" },
  { label: "5xx responses", q: "status:>=500" },
  { label: "4xx responses", q: "status:400..499" },
  { label: "Slower than 1 s", q: "duration:>1s" },
  { label: "Timeouts", q: "timeout OR ETIMEDOUT" },
  { label: "Database errors", q: '(ECONNREFUSED OR deadlock OR "too many connections") level:>=warn' },
  { label: "Crashes and restarts", q: '(panic OR "uncaught exception" OR SIGTERM OR SIGKILL) level:>=warn' },
  { label: "Without health checks", q: '-"/health" -"/ready"' },
];
const SYNTAX: [string, string][] = [
  ["timeout", "contains the word, in any case"],
  ['"slow query"', "contains the phrase"],
  ["/time.?out/i", "regular expression"],
  ["a OR b   -a   ( )", "either, not, grouping"],
  ["status:>=500", "a field compared"],
  ["duration:>1.5s", "a duration compared"],
  ["path:/orders/*", "* stands for anything"],
  ["method:POST", "any JSON or key=value field"],
];
const TYPING_MS = 250;

export function QueryBar({ value, onApply, live, inputRef, saving, onOpenSaved, className }: {
  value: string; // the filter in use
  onApply(q: string): void;
  live: boolean;
  inputRef: RefObject<HTMLInputElement | null>;
  saving?: SavedLogQuery["payload"]; // what "save" keeps; absent where a filter can't be saved
  onOpenSaved(q: SavedLogQuery): void;
  className?: string;
}) {
  const [draft, setDraft] = useState(value);
  // A filter that comes from elsewhere (a link, a click on a field) replaces what is typed; the one sent from here comes back
  // a moment later and doesn't.
  const [known, setKnown] = useState({ value, sent: value });
  if (known.value !== value) {
    setKnown({ value, sent: value });
    if (value !== known.sent) setDraft(value);
  }
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const parsed = useMemo(() => parseQuery(draft), [draft]);
  const changed = draft.trim() !== value.trim();
  const apply = useCallback(
    (q: string) => {
      if (q.trim() !== value.trim() && parseQuery(q).ok) {
        setKnown((k) => ({ ...k, sent: q.trim() }));
        onApply(q.trim());
      }
    },
    [value, onApply],
  );
  useEffect(() => {
    if (!live || !changed) return;
    const t = setTimeout(() => apply(draft), TYPING_MS);
    return () => clearTimeout(t);
  }, [live, changed, draft, apply]);
  const run = (q: string) => {
    apply(q);
    rememberQuery(q);
  };
  const pick = (q: string) => {
    setDraft(q);
    run(q);
    close();
    inputRef.current?.focus();
  };
  const problem = !parsed.ok ? parsed.error : undefined;
  const hint = parsed.ok ? parsed.hint : undefined;
  return (
    <Popup
      open={open}
      onClose={close}
      label="Filters"
      className={cx("min-w-0 flex-1 md:min-w-[260px]", className)}
      panelClassName="right-0 w-full origin-top-right p-3 md:w-[680px] md:max-w-[calc(100vw-2rem)]"
      trigger={
        <>
          <form
            role="search"
            onSubmit={(e) => (e.preventDefault(), run(draft))}
            // Leaving the box applies it in Live, ahead of the typing pause: a write to the URL after a click on a link would
            // cancel that navigation.
            onBlur={(e) => live && !e.currentTarget.contains(e.relatedTarget) && apply(draft)}
            className={cx("flex h-9 min-w-0 items-center gap-2 rounded-lg border bg-panel-2 pl-3 pr-1 focus-within:border-accent pointer-coarse:h-10", problem ? "border-down/60" : "border-line")}
          >
            <Search className="size-3.5 flex-none text-fg-3" aria-hidden />
            <input
              ref={inputRef}
              value={draft}
              onChange={(e) => (setDraft(e.target.value), close())}
              onKeyDown={(e) => {
                if (e.key !== "Escape" || open) return;
                e.stopPropagation();
                if (!live) setDraft(value);
                e.currentTarget.blur();
              }}
              spellCheck={false}
              autoCapitalize="none"
              autoComplete="off"
              enterKeyHint="search"
              placeholder={'Filter: timeout   status:>=500   "slow query"   -health'}
              aria-label="Filter the lines"
              aria-invalid={!!problem}
              aria-describedby={problem || hint ? "log-filter-note" : undefined}
              className="h-full min-w-0 flex-1 bg-transparent font-mono text-[13.5px] outline-none placeholder:font-sans placeholder:text-fg-3"
            />
            {!live && changed && !problem && <Button type="submit" size="sm" variant="primary">Search <CornerDownLeft className="size-3" /></Button>}
            {draft && <IconButton type="button" label="Clear the filter" onClick={() => (setDraft(""), apply(""), inputRef.current?.focus())} className="!size-7"><X className="size-3.5" /></IconButton>}
            <IconButton type="button" label="Saved, recent and ready-made filters" aria-expanded={open} onClick={() => setOpen((o) => !o)} className="!size-7"><Bookmark className="size-3.5" /></IconButton>
          </form>
          {(problem || hint) && !open && (
            <p id="log-filter-note" role={problem ? "alert" : undefined} className={cx("absolute left-0 top-[calc(100%+4px)] z-30 max-w-full rounded-lg border border-line bg-panel px-2.5 py-1.5 text-[13px] shadow-float", problem ? "text-down" : "text-fg-2")}>
              {problem ?? hint}
            </p>
          )}
        </>
      }
    >
      <Menu draft={draft} valid={parsed.ok} saving={saving} onPick={pick} onOpenSaved={(q) => (close(), onOpenSaved(q))} />
    </Popup>
  );
}

// Mounted while it is open, so the lists of this browser are read afresh.
function Menu({ draft, valid, saving, onPick, onOpenSaved }: { draft: string; valid: boolean; saving?: SavedLogQuery["payload"]; onPick(q: string): void; onOpenSaved(q: SavedLogQuery): void }) {
  const server = useSavedQueries();
  const [recent] = useState(recentQueries);
  const [mine, setMine] = useState(browserQueries);
  const [name, setName] = useState<string | null>(null); // while a name is asked for
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const attempt = async (what: () => Promise<void>) => {
    setBusy(true);
    setError(undefined);
    try {
      await what();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const keep = (list: { name: string; q: string }[]) => {
    keepInBrowser(list);
    setMine(list);
  };
  const save = (e: FormEvent) => {
    e.preventDefault();
    const as = name?.trim();
    if (!as || busy) return;
    void attempt(async () => {
      if (server.available && saving) await server.save(as, saving);
      else keep([{ name: as, q: draft }, ...mine.filter((x) => x.name !== as)]);
      setName(null);
    });
  };
  const canSave = !!saving && valid && !!saving.query;
  return (
    <div className="grid gap-4 text-[13.5px] md:grid-cols-2">
      <div className="min-w-0 space-y-3">
        <Group title="Ready-made">{PRESETS.map((p) => <Item key={p.q} label={p.label} q={p.q} onClick={() => onPick(p.q)} />)}</Group>
        {recent.length > 0 && <Group title="Recent">{recent.map((q) => <Item key={q} q={q} onClick={() => onPick(q)} />)}</Group>}
      </div>
      <div className="min-w-0 space-y-3">
        <Group title="Saved" action={canSave && name === null && <button className="text-accent hover:underline pointer-coarse:py-1.5" onClick={() => setName("")}>Save this one</button>}>
          {name !== null && (
            <form onSubmit={save} className="flex items-center gap-1.5 px-2 pb-1">
              <input autoFocus value={name} onChange={(e) => setName(e.target.value)} maxLength={80} placeholder="Name" aria-label="Name of the filter" className="h-8 min-w-0 flex-1 rounded-md border border-line bg-panel-2 px-2 outline-none focus:border-accent" />
              <Button type="submit" size="sm" variant="primary" disabled={!name.trim() || busy}>Save</Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => setName(null)}>Cancel</Button>
            </form>
          )}
          {error && <p className="px-2 text-down">{error}</p>}
          {server.list.map((s) => (
            <Item
              key={s.id}
              label={s.name}
              icon={s.visibility === "team" ? <Users className="size-3 flex-none self-center text-fg-3" aria-label="shared with the team" /> : undefined}
              q={s.payload.query || "every line"}
              title={`${s.payload.env ?? "this environment"} · ${s.payload.services?.join(", ") ?? (s.payload.env ? "all services" : "the services chosen now")} · ${rangeLabel(last(s.payload.minutes)).toLowerCase()}`}
              onClick={() => onOpenSaved(s)}
              onRemove={(s.canEdit ?? s.mine) === false ? undefined : () => void attempt(() => server.remove(s.id))}
            />
          ))}
          {mine.map((s) => <Item key={s.name} label={s.name} icon={<Star className="size-3 flex-none self-center text-fg-3" aria-label="kept in this browser" />} q={s.q} onClick={() => onPick(s.q)} onRemove={() => keep(mine.filter((x) => x !== s))} />)}
          {!server.list.length && !mine.length && name === null && <p className="px-2 text-fg-3">A saved filter keeps the environment, the services and the length of time. Live is kept as the last hour.</p>}
        </Group>
        <Group title="How to write one" action={<Link href="/docs/log-queries" className="text-accent hover:underline">All of it</Link>}>
          <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-1 px-2">
            {SYNTAX.map(([a, b]) => [<dt key={a} className="whitespace-pre font-mono text-[12.5px]">{a}</dt>, <dd key={b} className="text-fg-3">{b}</dd>])}
          </dl>
        </Group>
      </div>
    </div>
  );
}

function Group({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section>
      <div className="mb-1 flex items-center justify-between px-2 text-[12.5px]"><h3 className="eyebrow">{title}</h3>{action}</div>
      {children}
    </section>
  );
}

function Item({ label, icon, q, title, onClick, onRemove }: { label?: string; icon?: ReactNode; q: string; title?: string; onClick(): void; onRemove?(): void }) {
  return (
    <div className="group flex items-center">
      <button onClick={onClick} title={title ?? q} className="flex min-w-0 flex-1 items-baseline gap-2 rounded-md px-2 py-1 text-left hover:bg-panel-3 pointer-coarse:py-2">
        {label && <span className="flex-none">{label}</span>}
        {icon}
        <span className="truncate font-mono text-[12.5px] text-fg-3">{q}</span>
      </button>
      {onRemove && <IconButton label={`Delete ${label}`} onClick={onRemove} className="!size-7 opacity-0 focus-visible:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100"><Trash2 className="size-3" /></IconButton>}
    </div>
  );
}
