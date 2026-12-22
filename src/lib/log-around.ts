// The lines around one moment of one log stream, from GetLogEvents pages (pure; the reads are the caller's). A page can
// be short or empty with more behind it: only a token that comes back unchanged is the end of the stream, so each side
// is paged until it has its lines. Both ends come back as tokens, so the view can be extended in either direction.
type Line = { ts: number; msg: string };
type Page = { events: Line[]; forward: string; backward: string };
export type ReadPage = (o: { token?: string; fromHead?: boolean; start?: number; end?: number; limit: number }) => Promise<Page>;

export interface LogsAround {
  before: Line[]; // strictly before `ts`, oldest first
  // From `ts` on, in stream order: it starts with every line of that millisecond, so the exact line is the n-th one with
  // its text among those.
  after: Line[];
  backward: string; // continues before the first line of `before`
  forward: string; // continues after the last line of `after`
}

const MAX_PAGES = 8; // per side: a run of empty pages can't hold a request for long

async function side(read: ReadPage, first: Parameters<ReadPage>[0], dir: "backward" | "forward", want: number) {
  const out: Line[] = [];
  let token: string | undefined;
  for (let i = 0; i < MAX_PAGES && out.length < want; i++) {
    const limit = want - out.length;
    const p = await read(token ? { token, fromHead: dir === "forward", limit } : { ...first, limit });
    if (dir === "forward") out.push(...p.events);
    else out.unshift(...p.events);
    if (p[dir] === token) break;
    token = p[dir];
  }
  return { lines: out, token: token ?? "" };
}

// `n` lines on each side of `ts`, plus the line itself.
export async function readAround(read: ReadPage, ts: number, n: number): Promise<LogsAround> {
  const [b, a] = await Promise.all([
    side(read, { end: ts, fromHead: false, limit: n }, "backward", n),
    side(read, { start: ts, fromHead: true, limit: n + 1 }, "forward", n + 1),
  ]);
  return { before: b.lines, after: a.lines, backward: b.token, forward: a.token };
}
