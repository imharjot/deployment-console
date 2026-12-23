"use client";
// Settings → Overview: one row per section with a live line about its state, so nothing has to be hunted for.
// Reads only what other pages already poll (SWR shares the requests); admin-only data is asked for by admins only.
import { ChevronRight, Lock } from "lucide-react";
import Link from "next/link";
import useSWR from "swr";
import type { IntegrationList } from "@/components/ticket-button";
import { cx } from "@/components/ui";
import { ROLE_INFO, displayName, useMe } from "@/components/user-menu";
import { useCapability, useEnvList } from "@/lib/client/env";
import { useTheme } from "@/lib/client/theme";
import { usePerfChoice } from "@/lib/client/perf";
import type { ConnectionView } from "@/lib/connection-rules";
import { SETTINGS_SECTIONS, lockedFor, type SettingsSection } from "./sections";

type Status = { text: string; tone?: "ok" | "warn" | "muted" };

export default function SettingsOverview() {
  const me = useMe().data;
  const role = me?.user.role;
  const admin = !!me?.perms.includes("admin");
  const envs = useEnvList().data;
  const cap = useCapability();
  const users = useSWR<unknown[]>(admin ? "/api/users" : null).data;
  const integrations = useSWR<IntegrationList>("/api/integrations").data;
  const connection = useSWR<ConnectionView>(admin ? "/api/connection" : null, { revalidateOnFocus: false }).data;
  const { choice } = useTheme();
  const perf = usePerfChoice();

  const enabled = integrations?.integrations.filter((i) => i.enabled).length;
  const status: Record<string, Status | undefined> = {
    "/settings/aws": connection
      ? connection.identityError
        ? { text: "AWS didn't confirm the sign-in", tone: "warn" }
        : connection.source === "aws"
          ? { text: `${connection.identity ? `AWS account ${connection.identity.account}` : "Your AWS account"} · home ${connection.home}`, tone: "ok" }
          : { text: "Simulated account (Acme)", tone: "muted" }
      : undefined,
    "/settings/interface": { text: `${choice === "system" ? "System theme" : choice === "dark" ? "Dark theme" : "Light theme"} · ${perf.level === "lite" ? "lite effects" : "full effects"}${perf.choice === "auto" ? " (auto)" : ""}`, tone: "muted" },
    "/settings/account": me ? { text: `${displayName(me.user)} · ${ROLE_INFO[me.user.role].label}`, tone: "muted" } : undefined,
    "/settings/environments": envs ? { text: envs.length ? `${envs.length} environment${envs.length === 1 ? "" : "s"} · ${envs.map((e) => e.label).join(", ")}` : "No environments discovered yet", tone: envs.length ? "ok" : "warn" } : undefined,
    "/settings/permissions": cap ? (cap.readOnly ? { text: "Read-only identity: changes stay disabled", tone: "warn" } : cap.denied.length ? { text: `${cap.denied.length} action${cap.denied.length === 1 ? "" : "s"} denied or likely denied`, tone: "warn" } : { text: "Actions allowed", tone: "ok" }) : undefined,
    "/settings/users": users ? { text: `${users.length} user${users.length === 1 ? "" : "s"}`, tone: "muted" } : undefined,
    "/automation": { text: "Approvals, runs, workflows, tokens", tone: "muted" },
    "/assistant": { text: "Your questions and the answers", tone: "muted" },
    "/settings/integrations": integrations ? { text: enabled ? `${enabled} enabled of ${integrations.integrations.length}` : "None enabled yet", tone: enabled ? "ok" : "muted" } : undefined,
  };

  return (
    <ul className="grid grid-cols-1 divide-y divide-line overflow-hidden rounded-2xl border border-line bg-panel shadow-card">
      {SETTINGS_SECTIONS.filter((s) => s.href !== "/settings").map((s) => (
        <SectionRow key={s.href} s={s} status={status[s.href]} locked={lockedFor(s, role)} />
      ))}
    </ul>
  );
}

function SectionRow({ s, status, locked }: { s: SettingsSection; status?: Status; locked: boolean }) {
  return (
    <li>
      <Link href={s.href} className="flex min-h-16 items-center gap-3 px-4 py-3 transition-colors duration-150 hover:bg-panel-2 focus-visible:outline-offset-[-2px] sm:px-5">
        <s.icon className="size-[18px] flex-none text-fg-3" strokeWidth={1.75} />
        <div className="min-w-0 flex-1 sm:flex sm:items-center sm:justify-between sm:gap-6">
          <div className="flex-none text-[14.5px] font-medium">{s.label}</div>
          <div className="mt-0.5 flex min-w-0 items-center gap-2 text-[13px] sm:mt-0">
            {locked ? (
              <span className="text-fg-3">{s.role === "admin" ? "Admins" : "Operators and admins"} only</span>
            ) : status ? (
              <>
                {status.tone !== "muted" && <span className={cx("size-1.5 flex-none rounded-full", status.tone === "warn" ? "bg-degraded" : "bg-up")} />}
                <span className={cx("truncate", status.tone === "warn" ? "text-degraded" : "text-fg-2")}>{status.text}</span>
              </>
            ) : (
              <span className="h-3.5 w-32 rounded bg-panel-2" />
            )}
          </div>
        </div>
        {locked ? <Lock className="size-4 flex-none text-fg-3" aria-label={`${s.role}s only`} /> : <ChevronRight className="size-4 flex-none text-fg-3" aria-hidden />}
      </Link>
    </li>
  );
}
