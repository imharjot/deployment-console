"use client";
// What a view built on one polled request shows, decided in one place: a placeholder until the first answer, the error
// only when there is nothing to keep, else the data, with a line above it when the last refresh failed or the data is
// old. Checking `error` before `data` is the mistake this exists to prevent: one failed poll would wipe the panel.
import type { ReactNode } from "react";
import type { SWRResponse } from "swr";
import { loadedAt } from "@/lib/client/env";
import { keptFreshness, loadedAs } from "@/lib/client/format";
import type { Freshness } from "@/lib/freshness";
import { FreshnessBanner } from "./freshness-banner";
import { Button, Empty, Skeleton } from "./ui";

export function Loaded<T>({ swr, url, source, freshness, staleAfterMs = 60_000, title = "Couldn't load this", loading, isEmpty = (d) => Array.isArray(d) && !d.length, empty, children }: {
  swr: Pick<SWRResponse<T>, "data" | "error" | "mutate">;
  url?: string | null; // the request, when it was read with trackedJson: says how old kept data is
  source: string; // where the data comes from, in the banner: "ECS events"
  freshness?: Freshness; // the server's own, when the answer carries one
  staleAfterMs?: number;
  title?: string; // the error's headline
  loading?: ReactNode;
  isEmpty?: (data: T) => boolean;
  empty: ReactNode;
  children: (data: T) => ReactNode;
}) {
  const { data, error, mutate } = swr;
  const as = loadedAs(swr, isEmpty);
  const retry = () => void mutate();
  if (as === "loading") return loading ?? <Skeleton className="h-40 rounded-2xl" />;
  if (as === "error")
    return (
      <Empty
        title={title}
        hint={
          <span className="grid justify-items-center gap-3">
            {error instanceof Error ? error.message : String(error)}
            <Button size="sm" onClick={retry}>Try again</Button>
          </span>
        }
      />
    );
  return (
    <>
      <FreshnessBanner f={keptFreshness({ data, error, base: freshness, loadedAt: loadedAt(url), source, staleAfterMs })} onRetry={retry} className="mb-3" />
      {as === "empty" ? empty : children(data as T)}
    </>
  );
}
