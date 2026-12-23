"use client";
// The small button that ends an editable row of a panel's Overview: what it does, or, disabled, why it can't now.
import { Pencil } from "lucide-react";
import type { ReactNode } from "react";
import { Tip } from "../ui";

export function EditButton({ label, why, onClick, children }: { label: string; why?: string; onClick(): void; children: ReactNode }) {
  const button = (
    <button
      onClick={onClick}
      disabled={!!why}
      aria-label={label}
      className="press inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[12px] text-accent enabled:hover:bg-accent-soft disabled:text-fg-3 disabled:opacity-60 pointer-coarse:min-h-10 pointer-coarse:px-3"
    >
      <Pencil className="size-3" /> {children}
    </button>
  );
  return why ? <Tip text={why}>{button}</Tip> : button;
}
