// What a task-definition revision would change against the one that runs, by name and never by value: a switch puts back
// everything a task definition holds, not only the code. Pure; src/lib/server/console.ts reads the two, the Revisions tab
// and the switch dialog say it.
export interface RevisionParts {
  image: string; // the main container's
  cpu?: string;
  memory?: string;
  containers?: { name: string; image: string; cpu?: number; memory?: number; memoryReservation?: number }[];
  // Undefined: they couldn't be read.
  env?: { container: string; environment: { name: string; value: string }[]; secrets: { name: string; valueFrom: string }[]; files: string[] }[];
}

export interface RevisionDiff {
  image: boolean; // the main container's image is another one
  otherImages: string[]; // the other containers whose image is another one, or that only one of the two has
  added: string[]; // variables only this revision has: a switch adds them
  removed: string[]; // variables only the live one has: a switch takes them away
  changed: string[];
  cpu?: [live: string, here: string];
  memory?: [live: string, here: string];
  limits?: string[]; // a container's own, beside the task's: "api memory limit 2048 → 256"
  variablesUnread?: true; // so nothing is known about them
}

// Every variable by container and name, with what it holds: the value of a plain one, the reference of a secret. An env
// file counts as one, by its name: what is in it isn't part of a revision.
function variables(env: NonNullable<RevisionParts["env"]>): Map<string, { name: string; holds: string }> {
  const out = new Map<string, { name: string; holds: string }>();
  for (const c of env) {
    for (const e of c.environment) out.set(`${c.container}|${e.name}`, { name: e.name, holds: `=${e.value}` });
    for (const s of c.secrets) out.set(`${c.container}|${s.name}`, { name: s.name, holds: `@${s.valueFrom}` });
    for (const f of c.files) out.set(`${c.container}|file|${f}`, { name: f.split("/").pop() || f, holds: "" });
  }
  return out;
}

export function revisionDiff(here: RevisionParts, live: RevisionParts, main?: string): RevisionDiff {
  const image = (p: RevisionParts, name: string) => p.containers?.find((c) => c.name === name)?.image;
  const names = new Set([...(here.containers ?? []), ...(live.containers ?? [])].map((c) => c.name).filter((n) => n !== main));
  const a = live.env && variables(live.env), b = here.env && variables(here.env);
  const list = (keys: string[], from: ReturnType<typeof variables>) => [...new Set(keys.map((k) => from.get(k)!.name))].sort();
  const size = (x?: string, y?: string): [string, string] | undefined => (x !== y ? [x ?? "unset", y ?? "unset"] : undefined);
  const cpu = size(live.cpu, here.cpu), memory = size(live.memory, here.memory);
  // Without a size of the task the main container's stands for it: not said twice.
  const limits = (live.containers ?? []).flatMap((x) => {
    const y = here.containers?.find((c) => c.name === x.name);
    if (!y) return [];
    return ([["CPU", x.cpu, y.cpu, cpu], ["memory limit", x.memory, y.memory, memory], ["memory reservation", x.memoryReservation, y.memoryReservation, undefined]] as const).flatMap(([what, was, is, said]) => {
      const s = size(was?.toString(), is?.toString());
      return !s || (x.name === main && s.join() === said?.join()) ? [] : [`${x.name} ${what} ${s.join(" → ")}`];
    });
  });
  return {
    image: here.image !== live.image,
    otherImages: [...names].filter((n) => image(here, n) !== image(live, n)).sort(),
    added: a && b ? list([...b.keys()].filter((k) => !a.has(k)), b) : [],
    removed: a && b ? list([...a.keys()].filter((k) => !b.has(k)), a) : [],
    changed: a && b ? list([...b.keys()].filter((k) => a.has(k) && a.get(k)!.holds !== b.get(k)!.holds), b) : [],
    ...(cpu ? { cpu } : {}), ...(memory ? { memory } : {}), ...(limits.length ? { limits } : {}), ...(a && b ? {} : { variablesUnread: true as const }),
  };
}

const SHOWN = 4;
const some = (names: string[]) => (names.length > SHOWN ? `${names.slice(0, SHOWN).join(", ")} and ${names.length - SHOWN} more` : names.join(", "));

// What a switch to it changes besides the main image: "changes LOG_LEVEL", "removes FLAG", "CPU 256 → 512".
export const settingsChanged = (d: RevisionDiff): string[] => [
  ...(d.changed.length ? [`changes ${some(d.changed)}`] : []),
  ...(d.added.length ? [`adds ${some(d.added)}`] : []),
  ...(d.removed.length ? [`removes ${some(d.removed)}`] : []),
  ...(d.cpu ? [`CPU ${d.cpu.join(" → ")}`] : []),
  ...(d.memory ? [`memory ${d.memory.join(" → ")}`] : []),
  ...(d.limits ?? []),
  ...(d.otherImages.length ? [`another image of ${some(d.otherImages)}`] : []),
];

// The line of a revision: what a switch to it would do, compared with the live one.
export function diffText(d: RevisionDiff): string {
  const rest = settingsChanged(d);
  const unread = d.variablesUnread ? ["variables couldn't be compared"] : [];
  const head = d.image ? "Another image" : "Same image as live";
  return [head, ...(rest.length ? rest : d.variablesUnread ? [] : ["same variables, CPU and memory"]), ...unread].join(" · ");
}

// What the switch dialog says first, when more than the code goes back or forward. undefined: nothing to add.
export function switchWarning(d: RevisionDiff): string | undefined {
  const rest = settingsChanged(d);
  if (rest.length) return `${d.image ? "Not only the code changes. This revision also differs from the running one" : "The image stays the same. This revision differs from the running one"}: ${rest.join(", ")}.`;
  if (d.variablesUnread) return "Whether its variables differ from the running revision's couldn't be read.";
  return undefined;
}
