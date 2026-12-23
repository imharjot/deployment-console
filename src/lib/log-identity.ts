// A short name for a line's text. A line is told apart by its stream, time, text and which copy of that text it is; the
// text can be a megabyte, so a link or a request carries this instead. The browser and the server compute the same one
// (crypto.subtle is missing on plain http, hence a hand-rolled hash: cyrb53, 53 bits). Not for anything secret.
export function lineHash(text: string): string {
  let a = 0xdeadbeef, b = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}

// The position of the n-th line (from 0) with this time, stream and text; -1 when it isn't there.
export function findLine<L>(
  lines: readonly L[], at: (l: L) => { ts: number; stream: string; msg: string }, want: { ts: number; stream: string; hash: string; copy: number },
): number {
  let n = 0;
  return lines.findIndex((x) => {
    const l = at(x);
    return l.ts === want.ts && l.stream === want.stream && lineHash(l.msg) === want.hash && n++ === want.copy;
  });
}
