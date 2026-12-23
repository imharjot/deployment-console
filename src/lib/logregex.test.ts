// The rewriting of browser patterns for Logs Insights. Each expectation was checked against CloudWatch, which runs Java's
// engine: what is rewritten here is what that engine reads differently without an error.
import assert from "node:assert/strict";
import { test } from "node:test";
import { forBrowser, PlanError, stripAnsi, toInsights, untilKey, wildcard } from "./logregex.ts";

test("a plain pattern stays as it is, with slashes escaped once", () => {
  assert.equal(toInsights("a/b\\/c", ""), "a\\/b\\/c");
  assert.equal(toInsights("(?:a|b)+\\d{2,3}[^\"x]", ""), "(?:a|b)+\\d{2,3}[^\"x]");
});

test("case is ignored beyond ASCII, as in a browser", () => {
  assert.equal(toInsights("josé", "i"), "(?iu)josé");
});

test("anchors, dots, spaces and word edges keep the browser's meaning", () => {
  assert.equal(toInsights("^a$"), "^a\\z", "$ alone would also match before a last line break");
  assert.equal(toInsights("^a$", "m"), String.raw`(?<![^\n\r\u2028\u2029])a(?![^\n\r\u2028\u2029])`);
  assert.equal(toInsights("a.b"), String.raw`a[^\n\r\u2028\u2029]b`);
  assert.equal(toInsights("a.b", "s"), String.raw`a[\s\S]b`);
  assert.match(toInsights("a\\sb"), /^a\[ .*\\u00a0.*\]b$/);
  assert.equal(toInsights("\\bx"), String.raw`(?:(?<=\w)(?!\w)|(?<!\w)(?=\w))x`);
});

test("characters Java gives a meaning stay characters", () => {
  assert.equal(toInsights("[[&]]"), "[\\[\\&]\\]");
  assert.equal(toInsights('{"a"}'), '\\{"a"\\}');
  assert.equal(toInsights("\\h\\v"), "h\\x0b");
  assert.equal(toInsights("[^]"), "[\\s\\S]");
});

test("what can't be said exactly is refused with a sentence", () => {
  for (const [p, f] of [["(a)\\1", ""], ["(?<=a)b", ""], ["(?<!a)b", ""], ["a", "y"]]) assert.throws(() => toInsights(p, f), PlanError, p);
  assert.equal(toInsights("a(?=b)(?!c)"), "a(?=b)(?!c)", "look-ahead works in both");
});

// Insights takes the slash after `\\\\` for an escaped one and reads on into the next pattern.
test("no pattern ends in a backslash, so the next term of a query stays its own", () => {
  assert.equal(toInsights("C:\\\\logs\\\\"), "C:\\\\logs\\x5c");
  assert.equal(toInsights("[\\\\]\\\\\\/"), "[\\\\]\\\\\\/");
});

test("Unicode properties: the names both engines know, the rest refused", () => {
  assert.equal(toInsights("\\p{L}[\\P{gc=Nd}]", "u"), "\\p{L}[\\P{Nd}]");
  assert.equal(toInsights("\\p{Script=Greek}\\p{sc=Han}", "u"), "\\p{script=Greek}\\p{script=Han}");
  assert.equal(toInsights("\\p{L}"), "p\\{L\\}", "without the u flag it is text");
  for (const [p, f] of [["\\p{Letter}", "u"], ["\\p{Lowercase}", "u"], ["\\P{Lu}", "iu"], ["\\p{Lt}", "iu"], ["(?i:a)b", "u"]]) {
    assert.throws(() => toInsights(p, f), PlanError, p);
  }
});

test("a group name used twice is kept once", () => {
  assert.equal(toInsights("(?<a>x)|(?<a>y)"), "(?<a>x)|(y)");
});

test("a key is found in its own object only, past strings and nested objects", () => {
  const re = new RegExp(forBrowser(`^\\{${untilKey('"id" *:')} *(\\d+)`));
  assert.equal(re.exec('{"a":{"id":1,"b":[{"id":2}]},"t":"\\"id\\":3 }{","id":4}')?.[1], "4");
  assert.equal(re.exec('{"a":{"id":1}}'), null);
});

test("terminal colours are removed for display", () => {
  assert.equal(stripAnsi("\x1b[1;31mERROR\x1b[0m x"), "ERROR x");
  assert.equal(stripAnsi("[31m is text"), "[31m is text");
});

test("stars match like a file name pattern, and a long line that doesn't match costs no more than one that does", () => {
  // The plain translation is right but slow: it is the reference here.
  const slow = (v: string, open: boolean) => {
    const body = v.split("*").map((x) => x.replace(/\./g, "\\.")).join(".*");
    return new RegExp(open ? body : `^${body}$`);
  };
  const texts = ["", "a", "ab", "aab", "abcab", "ba.b", "abab", "a\nb", "bcab", "xaxbxcx", "aXa", "ab.ab"];
  for (const v of ["*", "a*", "*b", "a*b", "a**b", "a*b*", "*a*b*", "ab*ab", "a*a", "*.*b", "a*b*c", "*ab*ab"]) {
    for (const open of [true, false]) {
      const re = new RegExp(forBrowser(wildcard(v, open)));
      for (const t of texts) assert.equal(re.test(t), slow(v, open).test(t), `${v} ${open} ${JSON.stringify(t)}`);
    }
  }
  const t0 = process.cpuUsage().user;
  assert.equal(new RegExp(forBrowser(wildcard("a*b*c*d"))).test("ab".repeat(16_000)), false);
  assert.ok(process.cpuUsage().user - t0 < 200_000);
});
