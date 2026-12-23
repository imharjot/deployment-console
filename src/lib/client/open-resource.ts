"use client";
// The open resource panel is ?r=<key> in the URL (overview, cloud map, resources table), so any link to a resource opens
// it, on whatever page the person already is, and Back closes it.
import { useSearchParams } from "next/navigation";
import { leave } from "./unsaved";
import { writeSearch } from "./url-state";

// Opens a resource's panel on the current page (null closes it). Opening adds a history entry; moving to another resource
// inside an open panel, and closing it, replace that entry. An entry left behind by a closed panel is used again for the
// next one, so looking at ten resources doesn't take ten presses of Back to leave the page. A panel with unsaved work
// asks first.
export function openResource(key: string | null) {
  const open = new URLSearchParams(window.location.search).get("r");
  const go = () => {
    const reuse = (window.history.state as { panelClosed?: boolean } | null)?.panelClosed;
    // ?tab= belongs to the resource it was opened with.
    writeSearch({ r: key, tab: null }, key ? { push: open === null && !reuse } : { state: { panelClosed: true } });
  };
  if (key === open) go();
  else leave(go);
}

// The key of the open resource, null when no panel is open.
export const useOpenResource = (): string | null => useSearchParams().get("r");
