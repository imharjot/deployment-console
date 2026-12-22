// The time range a request asks for: ?range=6h, ?from= and ?to= (ISO), or ?minutes=, up to 30 days. undefined when it
// names none, so that each route can say what it shows then. A range nobody can answer is a 400 that says why, never
// another range under the same name.
import { last, readRange, resolveRange } from "../timerange.ts";
import { HttpError } from "./errors.ts";

export function askedRange(q: { get(k: string): string | null }, now = Date.now()): { start: number; end: number } | undefined {
  if (!["range", "from", "to", "minutes"].some((k) => q.get(k))) return undefined;
  const { range, problem } = readRange(q, last(60), now);
  if (problem) throw new HttpError(400, problem);
  return resolveRange(range, now);
}
