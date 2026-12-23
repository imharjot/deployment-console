// The lines on screen as text to paste or a file to keep. Times are UTC, so a file means the same to everyone who opens it.
import { LEVELS, type LogStore } from "../../lib/logstore.ts";

const each = <T>(store: LogStore, f: (i: number) => T): T[] => Array.from({ length: store.visibleCount }, (_, row) => f(store.lineAt(row)));

// "2026-12-21T14:00:00.123Z api ecs/api/0a1b  <the line as it was written>"
export const asText = (store: LogStore): string =>
  each(store, (i) => {
    const s = store.stream[i];
    return `${new Date(store.ts[i]).toISOString()} ${[store.services[s], store.streams[s]].filter(Boolean).join(" ")}  ${store.msg[i]}`;
  }).join("\n");

// One JSON object per line, for jq and the like.
export const asNdjson = (store: LogStore): string =>
  each(store, (i) => {
    const s = store.stream[i], level = LEVELS[store.levelAt(i)];
    return JSON.stringify({
      time: new Date(store.ts[i]).toISOString(), ...(store.services[s] ? { service: store.services[s] } : {}), stream: store.streams[s],
      ...(level ? { level } : {}), message: store.msg[i],
    });
  }).join("\n");
