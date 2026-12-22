"use client";
// One service's logs in its panel: the same view as the Logs page. What it shows is kept here, not in the URL, which belongs to
// the page under the panel; "Open in Logs" takes it along.
import { ExternalLink } from "lucide-react";
import Link from "next/link";
import { useCallback, useMemo, useState } from "react";
import type { LogService } from "@/lib/log-services";
import { LogViewer } from "./log-viewer";
import { logsLink, readView, type LogScope, type LogView } from "./view";

export function ServiceLogs({ env, id, name }: { env: string; id: string; name: string }) {
  const scope = useMemo((): LogScope => ({ env, services: [id] }), [env, id]);
  const services = useMemo((): LogService[] => [{ id, name }], [id, name]);
  const [view, setView] = useState<LogView>(() => readView(new URLSearchParams()));
  const onView = useCallback((change: Partial<LogView>) => setView((v) => ({ ...v, ...change })), []);
  return (
    <LogViewer
      compact
      scope={scope}
      services={services}
      view={view}
      onView={onView}
      actions={<Link href={logsLink(scope, view)} className="mr-1 inline-flex items-center gap-1 whitespace-nowrap text-accent hover:underline"><span className="max-sm:sr-only">Open in Logs</span> <ExternalLink className="size-3.5" /></Link>}
    />
  );
}
