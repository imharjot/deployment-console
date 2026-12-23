"use client";
// Takes the lines on screen along: copied, or as a file. What a filter hides isn't in them, and the menu says how many are.
import { Download } from "lucide-react";
import { useCallback, useState } from "react";
import type { LogStore } from "@/lib/logstore";
import { useToast } from "../toast";
import { IconButton, copy } from "../ui";
import { asNdjson, asText } from "./export";
import { Popup } from "./popup";

function save(name: string, type: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function ExportMenu({ store, name, className }: { store: LogStore; name: string; className?: string }) {
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const toast = useToast();
  const n = store.visibleCount, count = `${n.toLocaleString()} line${n === 1 ? "" : "s"}`;
  const file = () => `${name.replace(/[^\w.-]+/g, "-")}-${new Date().toISOString().slice(0, 19).replace(/:/g, "")}`;
  const items: [string, () => void][] = [
    ["Copy as text", () => {
      void copy(asText(store));
      toast.push({ tone: "ok", title: `Copied ${count}` }, 2_500);
    }],
    ["Download text (.log)", () => save(`${file()}.log`, "text/plain", asText(store))],
    ["Download JSON lines (.ndjson)", () => save(`${file()}.ndjson`, "application/x-ndjson", asNdjson(store))],
  ];
  return (
    <Popup
      open={open}
      onClose={close}
      label="Copy or download"
      className={className}
      panelClassName="right-0 w-60 origin-top-right p-1.5"
      trigger={<IconButton label={n ? "Copy or download the lines shown" : "No lines to copy or download"} disabled={!n} aria-expanded={open} onClick={() => setOpen((o) => !o)}><Download className="size-4" /></IconButton>}
    >
      <p className="px-2 py-1 text-[12.5px] text-fg-3">The {count} shown</p>
      {items.map(([label, act]) => <button key={label} onClick={() => (act(), close())} className="block w-full rounded-lg px-2 py-1.5 text-left text-[14px] hover:bg-panel-3 pointer-coarse:py-2.5">{label}</button>)}
    </Popup>
  );
}
