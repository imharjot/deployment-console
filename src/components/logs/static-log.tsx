"use client";
// Lines that are all here already, in the same list and with the same detail as live logs: a CI job's log, the rows of an
// advanced query.
import { AnimatePresence } from "motion/react";
import { useCallback, useMemo, useRef, useState } from "react";
import { LogStore } from "@/lib/logstore";
import type { LogLine } from "@/lib/types";
import { useEscape } from "./use-escape";
import { LineDetail, type OpenLine } from "./line-detail";
import { LogList, type LogListHandle } from "./log-list";
import type { LogScope } from "./view";

export function openLine(store: LogStore, i: number): OpenLine {
  const s = store.stream[i];
  return { ts: store.ts[i], msg: store.msg[i], stream: store.streams[s] ?? "", group: store.groups[s], service: store.services[s], level: store.levelAt(i), copy: store.copyOf(i) };
}

export function FixedLines({ store, scope }: { store: LogStore; scope?: LogScope }) {
  const [selected, setSelected] = useState<number | null>(null);
  const list = useRef<LogListHandle>(null);
  const root = useRef<HTMLDivElement>(null);
  const close = useCallback(() => (setSelected(null), list.current?.focus()), []);
  useEscape(root, selected !== null, close);
  const i = selected === null ? -1 : store.indexOf(selected);
  return (
    <div ref={root} className="relative flex min-h-0 flex-1">
      <LogList ref={list} store={store} version={store.size} selected={selected} onOpen={setSelected} empty={<span className="text-[13px] text-fg-3">no lines</span>} />
      <AnimatePresence>{i >= 0 && <LineDetail key="line" line={openLine(store, i)} scope={scope} onClose={close} />}</AnimatePresence>
    </div>
  );
}

// A CI job's log: GitHub puts the time in front of each line.
export function StaticLog({ lines }: { lines: string[] }) {
  const store = useMemo(() => {
    const s = new LogStore();
    let ts = 0; // a line without a time belongs to the one before it
    s.append(lines.map((l): LogLine => {
      const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\s?(.*)$/.exec(l);
      if (m) ts = Date.parse(m[1]);
      return [ts, 0, m ? m[2] : l];
    }), ["job"]);
    return s;
  }, [lines]);
  return <FixedLines store={store} />;
}
