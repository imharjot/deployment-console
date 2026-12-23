"use client";
// One line opened (it stays open while the arrow keys move to the next one, with the same tab): its fields, each with "only these" and "leave these out", its text as it was written, and the lines around
// it. From here the whole request can be followed, and the line linked to or turned into a ticket.
import { Check, Copy, Link2, Minus, Plus, Waypoints, X } from "lucide-react";
import { motion } from "motion/react";
import { useMemo, useState, type ReactNode } from "react";
import { stamp } from "@/lib/client/format";
import { useZone } from "@/lib/client/clock-zone";
import { LEVELS, type Level } from "@/lib/logstore";
import { layOut } from "@/lib/logjson";
import { stripAnsi } from "@/lib/logregex";
import { sheet } from "../motion";
import { CreateTicketButton, logTicket } from "../ticket-button";
import { Button, IconButton, Segmented, copy, cx } from "../ui";
import { fieldsOf, requestOf, type Field } from "./detail";
import { LineContext } from "./line-context";
import { lineLink, lineParam, lineRef, type LogScope } from "./view";

export interface OpenLine {
  ts: number;
  msg: string;
  stream: string;
  group?: string;
  service?: string;
  level: Level;
  copy: number;
}

// A button that says for a moment that it copied.
function CopyButton({ text, label, icon, children }: { text: () => string; label: string; icon?: ReactNode; children?: ReactNode }) {
  const [done, setDone] = useState(false);
  const click = () => {
    copy(text());
    setDone(true);
    setTimeout(() => setDone(false), 1_200);
  };
  const mark = done ? <Check className="size-3.5 text-up" /> : (icon ?? <Copy className="size-3.5" />);
  return children ? <Button size="sm" variant="ghost" onClick={click} title={label}>{mark} {children}</Button> : <IconButton label={label} onClick={click} className="!size-6 pointer-coarse:!size-10">{mark}</IconButton>;
}

export function LineDetail({ line, scope, onTerm, onRequest, onClose }: {
  line: OpenLine;
  scope?: LogScope; // absent for lines that aren't CloudWatch's (a CI job): no link, no surroundings
  onTerm?(term: string): void;
  onRequest?(term: string): void;
  onClose(): void;
}) {
  const zone = useZone();
  const fields = useMemo(() => fieldsOf(line.msg), [line.msg]);
  const request = useMemo(() => requestOf(fields), [fields]);
  const [chosen, setTab] = useState<"fields" | "text" | "around">("fields");
  const tab = chosen === "fields" && !fields.length ? "text" : chosen;
  const ref = lineRef(line);
  const link = scope && lineLink(scope, ref);
  const url = () => new URL(link!, location.origin).href;
  return (
    // Covers the screen on phones; a side panel over the right of the list from `md`.
    <motion.aside {...sheet} aria-label="Log line" className="inset-y-0 right-0 flex w-full flex-col border-line bg-panel shadow-float max-md:fixed max-md:z-[70] max-md:pb-[env(safe-area-inset-bottom)] max-md:pt-[env(safe-area-inset-top)] md:absolute md:z-20 md:w-[min(600px,90%)] md:border-l">
      <div className="border-b border-line px-4 pb-2.5 pt-3">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 text-[13px]">
            <div className="font-medium tabular-nums">{stamp(line.ts, zone).replace(/(\d\d:\d\d:\d\d)/, `$1.${String(line.ts % 1000).padStart(3, "0")}`)}</div>
            <div className="truncate text-fg-3" title={line.stream}><span className={cx(line.level >= 5 ? "text-down" : line.level === 4 && "text-degraded")}>{LEVELS[line.level] || "no level"}</span>{line.service && ` · ${line.service}`} · <span className="font-mono text-[12px]">{line.stream}</span></div>
          </div>
          <IconButton label="Close (Esc)" onClick={onClose} className="-mr-2 -mt-1"><X className="size-4" /></IconButton>
        </div>
        <div className="-ml-2.5 mt-1.5 flex flex-wrap items-center gap-0.5">
          {request && onRequest && <Button size="sm" variant="ghost" className="text-accent" onClick={() => onRequest(request.term)} title={`${request.key} = ${request.value}`}><Waypoints className="size-3.5" /> All lines of this request</Button>}
          {link && <CopyButton text={url} label="Copy a link that opens this line" icon={<Link2 className="size-3.5" />}>Copy link</CopyButton>}
          <CopyButton text={() => line.msg} label="Copy the line as it was written">Copy line</CopyButton>
          {link && <CreateTicketButton {...logTicket(line, scope.env, link)} env={scope.env} target={line.service} variant="ghost" />}
        </div>
      </div>
      <div className="border-b border-line px-4 py-2">
        <Segmented id="log-detail" size="sm" value={tab} onChange={setTab} options={[...(fields.length ? [{ value: "fields" as const, label: "Fields" }] : []), { value: "text", label: "Text" }, ...(scope ? [{ value: "around" as const, label: "Lines around it" }] : [])]} />
      </div>
      {tab === "fields" ? (
        <div className="min-h-0 flex-1 overflow-auto py-1">{fields.map((f, i) => <FieldRow key={i} f={f} onTerm={onTerm} />)}</div>
      ) : tab === "text" ? (
        <pre className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-all p-4 font-mono text-[13px] leading-relaxed text-fg">{layOut(line.msg) ?? stripAnsi(line.msg)}</pre>
      ) : (
        <LineContext key={lineParam(ref)} scope={scope!} line={ref} />
      )}
    </motion.aside>
  );
}

function FieldRow({ f, onTerm }: { f: Field; onTerm?(term: string): void }) {
  const act = "!size-6 pointer-coarse:!size-10";
  return (
    <div className="group flex items-start gap-3 px-4 py-0.5 hover:bg-panel-2 focus-within:bg-panel-2">
      <span className="min-w-0 flex-1 sm:flex sm:gap-3">
        <span className="block break-all pt-0.5 text-[13px] text-fg-3 sm:w-40 sm:flex-none">{f.key}</span>
        <span className="block min-w-0 flex-1 whitespace-pre-wrap break-all pt-0.5 font-mono text-[12.5px] text-fg max-sm:pb-1">{f.value}</span>
      </span>
      <span className="flex flex-none opacity-0 focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100">
        {f.term && onTerm && (
          <>
            <IconButton label={`Only lines with ${f.key} = this`} onClick={() => onTerm(f.term!)} className={act}><Plus className="size-3.5" /></IconButton>
            <IconButton label={`Leave out lines with ${f.key} = this`} onClick={() => onTerm(`-${f.term}`)} className={act}><Minus className="size-3.5" /></IconButton>
          </>
        )}
        <CopyButton text={() => f.value} label={`Copy ${f.key}`} />
      </span>
    </div>
  );
}
