// JSON of log lines without rounding. JSON.parse turns a number into a double, which holds 15 to 17 digits: an order id or a
// time in nanoseconds would be shown, copied and searched with other digits than the line has.

const STRING = String.raw`"[^"\\]*(?:\\.[^"\\]*)*"`;
const STRINGS_AND_NUMBERS = new RegExp(String.raw`${STRING}|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?`, "g");
const PIECES = new RegExp(String.raw`${STRING}|[{}[\],:]|[^\s{}[\],:"]+`, "g");

// A number a double can't hold, as the line has it.
export class LongNumber {
  readonly text: string;
  constructor(text: string) {
    this.text = text;
  }
  toString() {
    return this.text;
  }
  toJSON() {
    return `\0${this.text}`; // jsonText() takes the quotes off again
  }
}
const MARKED = /^\0-?\d[\d.eE+-]*$/;

const tooLong = (n: string) => n.replace(/[eE].*$|[-.]/g, "").replace(/^0+/, "").length > 15 && String(Number(n)) !== n;

// JSON.parse, with a LongNumber for each number that would lose digits. Throws like JSON.parse.
export function parseJson(text: string): unknown {
  if (!/[\d.]{16}/.test(text)) return JSON.parse(text);
  const marked = text.replace(STRINGS_AND_NUMBERS, (t) => (t[0] !== '"' && tooLong(t) ? `"\\u0000${t}"` : t));
  return JSON.parse(marked, (_, v: unknown) => (typeof v === "string" && MARKED.test(v) ? new LongNumber(v.slice(1)) : v));
}

// JSON.stringify for what parseJson() returned.
export const jsonText = (v: unknown): string => JSON.stringify(v).replace(/"\\u0000(-?\d[\d.eE+-]*)"/g, "$1");

// A JSON text laid out over several lines with every value as it was written; undefined when it isn't JSON.
export function layOut(text: string): string | undefined {
  try {
    JSON.parse(text);
  } catch {
    return undefined;
  }
  const pieces = text.match(PIECES) ?? [];
  const opens = (t?: string) => t === "{" || t === "[", closes = (t?: string) => t === "}" || t === "]";
  let depth = 0, out = "";
  const line = () => `\n${"  ".repeat(depth)}`;
  pieces.forEach((t, i) => {
    if (opens(t) && !closes(pieces[i + 1])) {
      depth++;
      out += t + line();
    } else if (closes(t) && !opens(pieces[i - 1])) {
      depth--;
      out += line() + t;
    } else out += t === "," ? t + line() : t === ":" ? ": " : t;
  });
  return out;
}
