"use client";
// Variables tab: every environment variable of a service — plain values, secret references and env-file entries.
// Values stay masked until someone with the right role reveals them (audited). Editing works on a draft, which the panel
// holds so another tab keeps it (rules in src/lib/envvars.ts); saving shows the plan (names only), asks for the same
// confirmation as other actions, deploys or restarts, and follows the rollout to its end.
import { AlertTriangle, Check, Copy, Eye, EyeOff, FileText, KeyRound, Link2, Loader2, Lock, Pencil, Plus, Search, Trash2, Undo2, X } from "lucide-react";
import { useMemo, useState, type ClipboardEvent, type CSSProperties } from "react";
import useSWR, { useSWRConfig } from "swr";
import { postJson, putJson } from "@/lib/client/api";
import { trackedJson, useEnvInfo } from "@/lib/client/env";
import {
  applyDotenv, draftDirty, draftProblems, formatDotenv, hasLineBreak, isSecret, keepLineEndings, sameRollout, textDirty, varChanges,
  type DraftVar, type Rollout, type VarChanges, type VarsDraft, type VarSource,
} from "@/lib/envvars";
import type { ResourceView } from "@/lib/types";
import { useConfirm, useDiscard, useFollowVerification } from "../confirm";
import { Loaded } from "../loaded";
import { useToast } from "../toast";
import { Button, Chip, Empty, PasswordInput, Skeleton, copy, cx } from "../ui";
import { useRefreshWith } from "./refresh-with";

// Another service reading the same SSM parameter, secret or env file (b-discovery-variables).
interface Consumer {
  env: string;
  service: string;
  region?: string;
  protected: boolean;
  self?: true; // the console's own service
}
interface Var {
  container: string;
  name: string;
  source: VarSource;
  ref?: string;
  file?: string;
  sharedWith?: Consumer[];
  lockedWhy?: string; // why this person may not reveal or change it
}
interface VarsView extends Rollout {
  containers: { name: string; main: boolean }[];
  vars: Var[];
  files: { container: string; file: string; label: string; error?: string; sharedWith?: Consumer[]; lockedWhy?: string }[];
  canReveal: boolean;
  revealWhy?: string; // a warning when canReveal, the reason when not
  canEdit: boolean;
  editWhy?: string;
  why?: string; // older servers: the edit reason
  capability?: "denied" | "probably-denied"; // what the console's AWS identity may do here (F06)
  protected: boolean; // the strongest protection: the env, or a protected / unknown consumer of a shared value
  envProtected?: boolean;
  sharingUnknown?: string | boolean; // couldn't tell who else reads these values (the server says why)
}
type Revealed = Var & { value?: string; error?: string };
// One row of the editor: the variable as listed, and what is being done to it.
export type Draft = DraftVar & Pick<Var, "ref" | "sharedWith" | "lockedWhy">;
type EditorDraft = VarsDraft<Draft>;

const VALUE = "w-full min-w-0 rounded-lg border border-line bg-panel-2 px-2.5 font-mono text-[13.5px] text-fg outline-none focus:border-line-strong disabled:opacity-60";
const revisionOf = (arn: string) => arn.split(":").pop();
const keyOf = (v: Var) => `${v.container}|${v.source}|${v.file ?? ""}|${v.name}`;
const fileLabel = (arn: string) => arn.replace(/^arn:aws[\w-]*:s3:::/, "s3://");
const SOURCE: Record<VarSource, { label: string; icon: typeof KeyRound }> = {
  plain: { label: "task definition", icon: Lock },
  ssm: { label: "SSM", icon: KeyRound },
  secretsmanager: { label: "Secrets Manager", icon: KeyRound },
  file: { label: "env file", icon: FileText },
};

export function EnvVars({ r, draft, setDraft }: { r: ResourceView; draft: EditorDraft | null; setDraft(d: EditorDraft | null): void }) {
  const url = `/api/services/${r.env}/${r.id}/variables`;
  const swr = useSWR<VarsView>(url, trackedJson, { revalidateOnFocus: false });
  useRefreshWith(r, swr.mutate); // editing waits for a rollout to end, and a new revision outdates a draft
  return (
    <Loaded
      swr={swr}
      url={url}
      source="variables"
      title="Couldn't load variables"
      loading={<div className="space-y-2">{Array.from({ length: 6 }, (_, i) => <Skeleton key={i} className="h-11" />)}</div>}
      empty={null}
    >
      {(data) => <Variables r={r} url={url} data={data} reload={swr.mutate} draft={draft} setDraft={setDraft} />}
    </Loaded>
  );
}

function Variables({ r, url, data, reload, draft, setDraft }: {
  r: ResourceView;
  url: string;
  data: VarsView;
  reload(): Promise<VarsView | undefined>;
  draft: EditorDraft | null;
  setDraft(d: EditorDraft | null): void;
}) {
  // Values are shown only for the rollout they were read in: a deploy, or a restart after a secret changed, may have
  // brought others, and the old ones would pass for the current ones.
  const [seen, setSeen] = useState<(Rollout & { by: Map<string, Revealed> }) | null>(null);
  const values = seen && sameRollout(seen, data) ? seen : null;
  const [revealing, setRevealing] = useState(false);
  const [q, setQ] = useState("");
  const toast = useToast();

  const editWhy = data.editWhy ?? data.why;
  const reveal = async () => {
    setRevealing(true);
    try {
      const { values: list, ...at } = await postJson<Rollout & { values: Revealed[] }>(`${url}/reveal`, {});
      const read = { ...at, by: new Map(list.map((v) => [keyOf(v), v])) };
      if (!sameRollout(read, data)) await reload(); // the service moved on since the list was read
      setSeen(read);
      return read;
    } catch (e) {
      toast.push({ tone: "error", title: "Couldn't read values", body: (e as Error).message });
      return null;
    } finally {
      setRevealing(false);
    }
  };

  // The draft names the revision its values were read from: the list and the values must be of the same one.
  const startEdit = async () => {
    const read = values ?? (await reveal());
    const view = read && (await reload());
    if (!read || !view) return;
    if (!sameRollout(view, read)) {
      setSeen(null);
      toast.push({ tone: "info", title: "The service just changed", body: "These values were read before that. Press Edit again to start from the new ones." });
      return;
    }
    setDraft({
      revision: read.revision,
      main: view.containers.find((c) => c.main)?.name ?? view.containers[0]?.name ?? "",
      rows: view.vars.map((v, i) => {
        const value = read.by.get(keyOf(v))?.value ?? "";
        return { ...v, id: `v${i}`, value, original: value };
      }),
    });
  };
  const stopEdit = () => {
    setDraft(null);
    setSeen(null);
    void reload();
  };

  const counts = { secrets: data.vars.filter((v) => v.source === "ssm" || v.source === "secretsmanager").length, files: data.files.length };
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="mr-auto text-[14px] text-fg-3">
          {data.vars.length} variable{data.vars.length === 1 ? "" : "s"}
          {counts.secrets > 0 && ` · ${counts.secrets} secret${counts.secrets === 1 ? "" : "s"}`}
          {counts.files > 0 && ` · ${counts.files} env file${counts.files === 1 ? "" : "s"}`}
        </div>
        {!draft && (
          <>
            {data.canReveal && (
              <Button size="sm" onClick={() => (values ? setSeen(null) : reveal())} disabled={revealing} title={data.revealWhy}>
                {revealing ? <Loader2 className="size-3.5 animate-spin" /> : values ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                {values ? "Hide values" : "Reveal values"}
              </Button>
            )}
            <Button size="sm" variant="primary" onClick={startEdit} disabled={!data.canEdit || revealing} tip={editWhy}>
              <Pencil className="size-3.5" /> Edit
            </Button>
          </>
        )}
      </div>
      {!data.canReveal && <p className="text-xs text-fg-3">Values are hidden. {data.revealWhy ?? data.why}</p>}
      {/* Enabled, but AWS may refuse: say it before anyone starts editing (F06). */}
      {(data.capability === "probably-denied" || (data.canEdit && editWhy) || (data.canReveal && data.revealWhy)) && (
        <div className="flex gap-2 rounded-xl border border-degraded/30 bg-degraded/8 px-3 py-2 text-xs text-degraded">
          <AlertTriangle className="mt-px size-3.5 flex-none" />
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {[data.capability === "probably-denied" ? "AWS permission not verified: saving or revealing may be refused." : undefined, data.canEdit ? editWhy : undefined, data.canReveal ? data.revealWhy : undefined].filter(Boolean).join(" ")}
          </span>
        </div>
      )}
      {data.sharingUnknown && (
        <p className="text-xs text-fg-3">
          {typeof data.sharingUnknown === "string" ? `${data.sharingUnknown[0].toUpperCase()}${data.sharingUnknown.slice(1)}` : "Couldn't tell whether other services read these secrets or files"}, so changes follow the protected-environment rules.
        </p>
      )}
      {data.protected && !data.envProtected && data.envProtected !== undefined && (
        <p className="flex items-center gap-1.5 text-xs text-fg-2">
          <Lock className="size-3 flex-none text-down" /> Some values are shared with a protected service: saving asks for the service name and a reason.
        </p>
      )}

      {data.files.filter((f) => f.error).map((f) => (
        <div key={f.file} className="flex gap-2 rounded-xl border border-degraded/30 bg-degraded/8 px-3 py-2 text-xs text-degraded">
          <AlertTriangle className="mt-px size-3.5 flex-none" />
          <span>Couldn&apos;t read {f.label}: {f.error}. Its variables aren&apos;t listed (the console needs s3:GetObject on it).</span>
        </div>
      ))}

      {draft ? (
        <Editor data={data} draft={draft} setDraft={setDraft} url={url} r={r} onDone={stopEdit} />
      ) : (
        <>
          {data.vars.length > 8 && (
            <label className="flex h-9 items-center gap-2 rounded-lg border border-line bg-panel px-3 text-[14px] text-fg-3 focus-within:border-line-strong">
              <Search className="size-3.5" />
              <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter by name" className="min-w-0 flex-1 bg-transparent text-fg outline-none placeholder:text-fg-3" />
            </label>
          )}
          {seen && !values && !revealing && (
            <p role="status" className="text-xs text-degraded">
              The service {seen.revision === data.revision ? "restarted" : `moved to revision ${revisionOf(data.revision)}`} after these values were revealed, so they are hidden again. Reveal them again to see what it runs with now.
            </p>
          )}
          <List data={data} values={values?.by ?? null} q={q} />
        </>
      )}
    </div>
  );
}

function SourceChip({ v }: { v: Var }) {
  const S = SOURCE[v.source];
  const detail = v.source === "file" ? fileLabel(v.file ?? "") : v.ref;
  return (
    <Chip tone="muted" className="min-w-0 max-w-full">
      <S.icon className="size-3 flex-none" />
      <span className="truncate" title={detail}>{S.label}{detail ? ` · ${detail}` : ""}</span>
    </Chip>
  );
}

function List({ data, values, q }: { data: VarsView; values: Map<string, Revealed> | null; q: string }) {
  const shown = data.vars.filter((v) => !q || v.name.toLowerCase().includes(q.toLowerCase()));
  const multi = data.containers.length > 1;
  if (!data.vars.length) return <Empty title="No environment variables" hint="This task definition sets none. Add one with Edit." />;
  if (!shown.length) return <Empty title="No variable matches" />;
  return (
    <ul className="divide-y divide-line overflow-hidden rounded-2xl border border-line bg-panel">
      {shown.map((v, i) => (
        <li key={keyOf(v)} className="grid gap-x-4 gap-y-1 px-4 py-2.5 sm:grid-cols-[minmax(150px,1fr)_minmax(0,1.5fr)_minmax(0,16rem)] sm:items-center">
          <div className="min-w-0">
            <div className="truncate font-mono text-[13.5px] text-fg">{v.name}</div>
            {multi && (i === 0 || shown[i - 1].container !== v.container) && <div className="eyebrow mt-0.5">{v.container}</div>}
          </div>
          <Value v={v} revealed={values?.get(keyOf(v))} />
          <div className="flex min-w-0 flex-wrap items-center gap-1 sm:justify-end sm:justify-self-end">
            <SourceChip v={v} />
            <Shared list={v.sharedWith ?? data.files.find((f) => f.file === v.file)?.sharedWith} />
            {v.lockedWhy && <span title={v.lockedWhy}><Chip tone="muted"><Lock className="size-3" /> locked</Chip></span>}
          </div>
        </li>
      ))}
    </ul>
  );
}

// "Shared with production/api" (and "this console" for the console's own service): changing the value changes theirs.
function Shared({ list }: { list?: Consumer[] }) {
  if (!list?.length) return null;
  const names = list.map((c) => (c.self ? "this console" : `${c.env}/${c.service}`));
  const prot = list.some((c) => c.protected || c.self);
  return (
    <span title={`Also read by ${names.join(", ")}. Saving changes the value for them too${prot ? "; a protected reader means the protected rules apply" : ""}.`}>
      <Chip tone={prot ? "bad" : "warn"} className="max-w-full">
        <Link2 className="size-3 flex-none" />
        <span className="truncate">shared with {names.length > 2 ? `${names.slice(0, 2).join(", ")} +${names.length - 2}` : names.join(", ")}</span>
      </Chip>
    </span>
  );
}

function Value({ v, revealed }: { v: Var; revealed?: Revealed }) {
  const [copied, setCopied] = useState(false);
  if (!revealed) return <span className="select-none font-mono text-[13.5px] tracking-widest text-fg-3">••••••••</span>;
  if (revealed.error) return <span className="text-xs text-down">{revealed.error}</span>;
  return (
    <span className="group/v flex min-w-0 items-center gap-2">
      <span className="max-h-60 min-w-0 overflow-y-auto whitespace-pre-wrap font-mono text-[13.5px] text-fg-2 [overflow-wrap:anywhere]">{revealed.value || <span className="text-fg-3">(empty)</span>}</span>
      <button
        aria-label={`Copy ${v.name}`}
        className="flex-none rounded text-fg-3 opacity-0 transition-opacity focus-visible:opacity-100 group-hover/v:opacity-100 hover:text-fg pointer-coarse:-m-3 pointer-coarse:p-3 pointer-coarse:opacity-100"
        onClick={() => {
          copy(revealed.value ?? "");
          setCopied(true);
          setTimeout(() => setCopied(false), 1200);
        }}
      >
        {copied ? <Check className="size-3.5 text-up" /> : <Copy className="size-3.5" />}
      </button>
    </span>
  );
}

// ---------- editor ----------

function Editor({ data, draft, setDraft, url, r, onDone }: { data: VarsView; draft: EditorDraft; setDraft(d: EditorDraft): void; url: string; r: ResourceView; onDone(): void }) {
  const editWhy = data.editWhy ?? data.why;
  const ask = useConfirm();
  const discard = useDiscard();
  const follow = useFollowVerification();
  const env = useEnvInfo(r.env);
  const { mutate } = useSWRConfig();
  const { rows, text, main } = draft;
  const [textProblems, setTextProblems] = useState<string[]>([]);
  const changes = useMemo(() => varChanges(rows), [rows]);
  const issues = draftProblems(rows);
  const dirty = changes.plain.length + changes.secrets.length + changes.files.length > 0;
  const outdated = data.revision !== draft.revision;
  const setRows = (next: Draft[]) => setDraft({ ...draft, rows: next });
  const update = (id: string, patch: Partial<Draft>) => setRows(rows.map((d) => (d.id === id ? { ...d, ...patch } : d)));
  const add = (target: string) => {
    const file = target === "plain" ? undefined : target;
    setRows([...rows, { id: `n${Date.now()}`, container: file ? (data.files.find((f) => f.file === file)?.container ?? main) : main, name: "", value: "", source: file ? "file" : "plain", file }]);
  };

  // "Edit as .env" covers the main container's plain variables, except those a line can't hold.
  const dotenv = text === undefined ? undefined : formatDotenv(rows, main);
  const setText = (t: string | undefined) => {
    setTextProblems([]);
    setDraft({ ...draft, text: t });
  };
  const applyText = () => {
    const next = applyDotenv(rows, main, text ?? "");
    if (next.problems.length) setTextProblems(next.problems);
    else setDraft({ ...draft, rows: next.rows, text: undefined });
  };

  const save = () => {
    const plainChanged = changes.plain.length > 0;
    const sharedProtected = data.protected && data.envProtected === false;
    ask({
      env: r.env,
      protectedEnv: data.protected,
      envLabel: sharedProtected ? `${env?.label ?? r.env} · shared with a protected service` : env?.label,
      title: `Save variables for ${r.name}?`,
      description: <Plan changes={changes} rows={rows} deploys={plainChanged} />,
      warnings: [data.capability === "probably-denied" ? "AWS permission not verified: AWS may refuse this change." : undefined, editWhy].filter((w): w is string => !!w),
      expected: data.protected ? r.id : "yes",
      needReason: data.protected,
      confirmLabel: plainChanged ? "Save & deploy" : "Save & restart",
      run: async (input) => {
        const res = await putJson<{ revision?: string; operationId: string; alsoUsedBy?: string[] }>(url, { revision: draft.revision, confirm: input.confirm, reason: input.reason, changes });
        follow({
          env: r.env, service: r.id, display: r.name, operationId: res.operationId, verb: res.revision ? `Variables, revision ${res.revision.split(":").pop()}` : "Variables, restart",
          note: res.alsoUsedBy?.length ? `Also used by ${res.alsoUsedBy.join(", ")}: they read the new values when their tasks restart.` : undefined,
        });
        void mutate((k) => typeof k === "string" && (k.startsWith(`/api/overview?env=${r.env}`) || k.includes(`/api/services/${r.env}/${r.id}`)));
        onDone();
      },
    });
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" onClick={() => add("plain")}><Plus className="size-3.5" /> Add variable</Button>
        {data.files.filter((f) => !f.error).map((f) => (
          <Button key={f.file} size="sm" variant="ghost" onClick={() => add(f.file)} title={`Add to ${f.label}`}><Plus className="size-3.5" /> Add to {f.label.split("/").pop()}</Button>
        ))}
        <Button size="sm" variant="ghost" onClick={() => (text === undefined ? setText(formatDotenv(rows, main).text) : discard(textDirty(draft) ? "the text you didn't apply" : undefined, () => setText(undefined)))}>
          <FileText className="size-3.5" /> {text === undefined ? "Edit as .env" : "Back to list"}
        </Button>
        <div className="ml-auto flex gap-2">
          <Button size="sm" variant="ghost" onClick={() => discard(draftDirty(draft) ? "your variable changes" : undefined, onDone)}><X className="size-3.5" /> Cancel</Button>
          <Button
            size="sm"
            variant="primary"
            onClick={save}
            disabled={outdated || !data.canEdit || text !== undefined || issues.length > 0 || !dirty}
            tip={outdated ? "The service runs another revision now" : !data.canEdit ? editWhy : text !== undefined ? "Apply the text to the draft first" : issues.length ? `Fix this first: ${issues[0]}` : dirty ? undefined : "Nothing has changed yet"}
          >
            <Check className="size-3.5" /> Review & save
          </Button>
        </div>
      </div>

      {outdated && (
        <div role="alert" className="flex gap-2 rounded-xl border border-degraded/30 bg-degraded/8 px-3 py-2 text-xs text-degraded">
          <AlertTriangle className="mt-px size-3.5 flex-none" />
          <span className="min-w-0">
            The service changed while you were editing: you started from revision {revisionOf(draft.revision)}, and it runs revision {revisionOf(data.revision)} now. Saving would undo that change, so it is refused.
            Copy what you typed, then Cancel and Edit again.
          </span>
        </div>
      )}

      {dotenv ? (
        <div className="space-y-2">
          <p className="text-xs text-fg-3">
            Plain variables of <span className="font-mono">{main}</span>, one <span className="font-mono">NAME=value</span> per line. Secrets and env-file entries stay as they are.
          </p>
          {dotenv.leftOut.length > 0 && (
            <p className="text-xs text-degraded">
              Not in this text, because a line can&apos;t hold {dotenv.leftOut.length === 1 ? "its value or name" : "their values or names"}: <span className="break-all font-mono">{dotenv.leftOut.join(", ")}</span>. {dotenv.leftOut.length === 1 ? "It stays as it is" : "They stay as they are"}; change {dotenv.leftOut.length === 1 ? "it" : "them"} in the list.
            </p>
          )}
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            aria-label={`Variables of ${main} as .env text`}
            spellCheck={false}
            rows={Math.min(24, Math.max(8, (text ?? "").split("\n").length + 1))}
            className="w-full rounded-xl border border-line bg-panel p-3 font-mono text-[13.5px] leading-relaxed text-fg outline-none focus:border-line-strong"
          />
          {textProblems.length > 0 && <ul className="space-y-0.5 text-xs text-down">{textProblems.map((p) => <li key={p}>{p}</li>)}</ul>}
          <Button size="sm" onClick={applyText}><Check className="size-3.5" /> Apply to draft</Button>
        </div>
      ) : (
        <ul className="divide-y divide-line overflow-hidden rounded-2xl border border-line bg-panel">
          {rows.map((d) => {
            const secret = isSecret(d.source);
            const isNew = d.original === undefined;
            const changed = !isNew && d.value !== d.original;
            return (
              <li key={d.id} className={cx("grid gap-x-3 gap-y-2 px-4 py-2.5 sm:grid-cols-[minmax(150px,1fr)_minmax(0,1.5fr)_minmax(0,18.5rem)] sm:items-center", d.deleted && "opacity-45")}>
                <div className="flex min-w-0 items-center gap-2">
                  {isNew ? (
                    <input
                      value={d.name}
                      onChange={(e) => update(d.id, { name: e.target.value.trim() })}
                      placeholder="NAME"
                      aria-label="Variable name"
                      spellCheck={false}
                      autoComplete="off"
                      autoCapitalize="off"
                      className={cx(VALUE, "h-9")}
                    />
                  ) : (
                    <span className={cx("truncate font-mono text-[13.5px]", d.deleted ? "text-fg-3 line-through" : "text-fg")}>{d.name}</span>
                  )}
                  {(isNew || changed) && !d.deleted && <span className="size-1.5 flex-none rounded-full bg-accent" title={isNew ? "new" : "changed"} />}
                </div>
                <ValueField d={d} secret={secret} onChange={(value) => update(d.id, { value })} />
                <div className="flex min-w-0 items-center justify-end gap-1.5">
                  <SourceChip v={d} />
                  {d.lockedWhy ? (
                    <span title={d.lockedWhy} className="grid size-7 place-items-center text-fg-3"><Lock className="size-3.5" aria-label={`locked: ${d.lockedWhy}`} /></span>
                  ) : secret ? (
                    changed && <Button size="sm" variant="ghost" onClick={() => update(d.id, { value: d.original ?? "" })} aria-label={`Undo ${d.name}`}><Undo2 className="size-3.5" /></Button>
                  ) : d.deleted ? (
                    <Button size="sm" variant="ghost" onClick={() => update(d.id, { deleted: false })} aria-label={`Keep ${d.name}`}><Undo2 className="size-3.5" /></Button>
                  ) : (
                    <Button size="sm" variant="ghost" onClick={() => (isNew ? setRows(rows.filter((x) => x.id !== d.id)) : update(d.id, { deleted: true }))} aria-label={`Remove ${d.name || "new variable"}`}><Trash2 className="size-3.5" /></Button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {issues.length > 0 && <ul className="space-y-0.5 text-xs text-down">{issues.map((p) => <li key={p}>{p}</li>)}</ul>}
      <p className="text-xs text-fg-3">
        Plain variables deploy a new task-definition revision. Secret values are written to SSM / Secrets Manager and env files to S3, then the service restarts so new tasks read them.
        Secrets can&apos;t be added or removed here — create them in AWS and reference them in the task definition.
      </p>
    </div>
  );
}

// A value exactly as it is: one line in an input, several (a certificate, formatted JSON) in a textarea, since an input
// drops line breaks without a word. That includes pasted ones, so a multi-line paste turns the field into a textarea.
function ValueField({ d, secret, onChange }: { d: Draft; secret: boolean; onChange(value: string): void }) {
  const [show, setShow] = useState(false);
  const [pasted, setPasted] = useState(false);
  const field = {
    value: d.value,
    disabled: d.deleted || !!d.lockedWhy,
    title: d.lockedWhy,
    placeholder: secret ? "new secret value" : "value",
    "aria-label": `Value of ${d.name || "new variable"}`,
    spellCheck: false,
    autoComplete: "off",
  };
  if (!hasLineBreak(d.value) && !hasLineBreak(d.original ?? "")) {
    const line = {
      ...field,
      className: cx(VALUE, "h-9"),
      onChange: (e: React.ChangeEvent<HTMLInputElement>) => onChange(e.target.value),
      onPaste: (e: ClipboardEvent<HTMLInputElement>) => {
        const text = e.clipboardData.getData("text/plain");
        if (!hasLineBreak(text.trim())) return; // one line, maybe with the line break that ended it: the input drops that
        e.preventDefault();
        const { selectionStart: from, selectionEnd: to } = e.currentTarget;
        onChange(d.value.slice(0, from ?? undefined) + text + d.value.slice(to ?? d.value.length));
        setPasted(true);
      },
    };
    return secret ? <PasswordInput {...line} /> : <input type="text" {...line} />;
  }
  return (
    <span className="relative block min-w-0">
      <textarea
        {...field}
        autoFocus={pasted} // it takes the place of the input that was pasted into
        rows={Math.min(10, d.value.split("\n").length + 1)}
        onChange={(e) => onChange(keepLineEndings(d.original ?? d.value, e.target.value))}
        style={secret && !show ? ({ WebkitTextSecurity: "disc" } as CSSProperties) : undefined}
        className={cx(VALUE, "block resize-y py-2 leading-relaxed", secret && "!pr-10")}
      />
      {secret && (
        <button type="button" onClick={() => setShow((x) => !x)} aria-label={show ? "Hide" : "Show"} aria-pressed={show} className="absolute right-0 top-0 grid h-9 w-10 place-items-center text-fg-3 hover:text-fg">
          {show ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
        </button>
      )}
    </span>
  );
}

function Plan({ changes, rows, deploys }: { changes: VarChanges; rows: Draft[]; deploys: boolean }) {
  const had = (container: string, name: string, source: VarSource, file?: string) => rows.some((d) => d.original !== undefined && d.container === container && d.name === name && d.source === source && d.file === file);
  const line = (label: string, names: string[], tone: string) => names.length > 0 && (
    <li className="flex gap-2"><span className={cx("w-16 flex-none", tone)}>{label}</span><span className="break-all font-mono text-[13px] text-fg">{names.join(", ")}</span></li>
  );
  return (
    <div className="space-y-3 text-[14px]">
      {changes.plain.map((p) => {
        const names = Object.keys(p.set);
        return (
          <div key={p.container}>
            <div className="eyebrow mb-1">task definition · {p.container}</div>
            <ul className="space-y-0.5">
              {line("add", names.filter((n) => !had(p.container, n, "plain")), "text-up")}
              {line("change", names.filter((n) => had(p.container, n, "plain")), "text-degraded")}
              {line("remove", p.remove, "text-down")}
            </ul>
          </div>
        );
      })}
      {changes.files.map((f) => {
        const names = Object.keys(f.set);
        return (
          <div key={f.file}>
            <div className="eyebrow mb-1">{fileLabel(f.file)}</div>
            <ul className="space-y-0.5">
              {line("add", names.filter((n) => !had(f.container, n, "file", f.file)), "text-up")}
              {line("change", names.filter((n) => had(f.container, n, "file", f.file)), "text-degraded")}
              {line("remove", f.remove, "text-down")}
            </ul>
          </div>
        );
      })}
      {changes.secrets.length > 0 && (
        <div>
          <div className="eyebrow mb-1">secret values</div>
          <ul>{line("update", changes.secrets.map((s) => s.name), "text-degraded")}</ul>
        </div>
      )}
      <p className="text-fg-3">
        {deploys ? "Registers a new task-definition revision and deploys it (the circuit breaker rolls back if it fails to start)." : "Writes the new values, then restarts the service so new tasks read them."} Values aren&apos;t shown here or stored in the audit log.
      </p>
    </div>
  );
}
