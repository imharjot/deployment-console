import { test } from "node:test";
import assert from "node:assert/strict";
import { levelFilter, planQuery, ALWAYS } from "../../lib/logplan.ts";
import { parseQuery } from "../../lib/logquery.ts";
import { columnsOf, countText, forCloudWatch, linesOf, QUERY_PRESETS, queryFromFilter, seriesOf } from "./insights.ts";

test("where selects what the page's filter selects: an error is what the page calls an error", () => {
  const errors = levelFilter((l) => l >= 5);
  for (const p of QUERY_PRESETS) {
    const sent = forCloudWatch(p.text("5m"));
    assert.equal(sent.includes(errors), /error/i.test(p.label), p.label);
    assert.ok(sent.length < 9_500 && !/^\s*\|?\s*where/m.test(sent), p.label);
  }
  const parsed = parseQuery("timeout level:>=error");
  assert.ok(parsed.ok);
  assert.ok(forCloudWatch(queryFromFilter("timeout", 5)).includes(planQuery(parsed.q!.node, 0, () => ALWAYS).filter!.split(" and ")[0].slice(1)));
});

test("where becomes commands in its place, and says what is wrong with it", () => {
  const timeout = "# where timeout\n| filter @message like /(?iu)timeout/\n# end of where";
  assert.equal(forCloudWatch("fields @message\n| where timeout\n| limit 5"), `fields @message\n${timeout}\n| limit 5`);
  assert.equal(forCloudWatch("fields @message\nwhere timeout\n| limit 5"), `fields @message\n${timeout}\n| limit 5`, "a bar in front is optional on a line of its own");
  assert.match(forCloudWatch("where $& timeout"), /^# where \$& timeout\nfilter /, "at the start it needs no pipe, and the text is taken as it is");
  assert.equal(forCloudWatch("filter @message like /where x/"), "filter @message like /where x/");
  assert.equal(forCloudWatch("# | where x\nlimit 5"), "# | where x\nlimit 5", "not in a comment");
  assert.throws(() => forCloudWatch("where a\n| where b"), /one where/);
  assert.throws(() => forCloudWatch("where status:(1 OR 2)"), /where: status/);
  assert.throws(() => forCloudWatch("where"), /needs a filter/);
  assert.throws(() => forCloudWatch("where | limit 5"), /needs a filter/);
});

test("a query on one line is the same query: where ends at the next bar, and nothing behind it is searched as text", () => {
  const flat = (q: string) => forCloudWatch(q).replace(/\s+/g, " ").replaceAll(" |", "|");
  for (const q of [
    "where level:>=error\n| stats count(*) as n",
    "fields @timestamp, @message\n| where level:>=error timeout\n| sort @timestamp desc\n| limit 5",
    'fields @message\n| where "a | b" path:"/x | y" -/time|out/i /api/users\n| filter @message like /x|y/\n| limit 5',
    "fields @message\n| where (a OR b) handler(ctx)\n| stats count(*) by bin(5m)",
  ]) {
    assert.equal(flat(q.replaceAll("\n", " ")), flat(q), q);
    assert.equal(flat(q.replaceAll("\n", "")), flat(q), `no space before the bar: ${q}`);
  }
  assert.ok(!/like \/[^/]*stats/.test(forCloudWatch("where level:>=error | stats count(*) as n")));
});

test("a bar that could be text or an end is refused, never guessed", () => {
  assert.throws(() => forCloudWatch("where a|b"), /where: .*quotes/);
  assert.throws(() => forCloudWatch("where (a | limit 5"), /where: missing \)/);
  assert.throws(() => forCloudWatch('where "a | limit 5'), /where: unclosed quote/);
  // "/health | stats avg(x) /" has the shape of a regular expression.
  assert.throws(() => forCloudWatch("where /health | stats sum(x) / 60"), /where: .*new line/);
  // What isn't a command goes to CloudWatch as one, and it says so.
  assert.match(forCloudWatch("where a | nonsense"), /# end of where\n\| nonsense$/);
});

test("rows are lines only when each has a time and a text; they come out oldest first", () => {
  const rows = [
    { "@timestamp": "2026-12-21 14:00:02.000", "@message": "c", "@logStream": "b" },
    { "@timestamp": "2026-12-21 14:00:01.000", "@message": "b", "@logStream": "a" },
    { "@timestamp": "2026-12-21 14:00:01.000", "@message": "a", "@logStream": "a" },
  ];
  const got = linesOf(rows)!;
  assert.deepEqual(got.lines.map((l) => l[2]), ["a", "b", "c"]);
  assert.equal(got.streams[got.lines[2][1]], "b");
  assert.deepEqual(linesOf([...rows].reverse())!.lines.map((l) => l[2]), ["a", "b", "c"], "also when the query sorts them so");
  assert.equal(linesOf([...rows, { "@message": "no time" } as never]), null);
  assert.equal(linesOf([{ "req.url": "/a", hits: "3" }]), null);
  assert.equal(linesOf([]), null);
});

test("counts per time are bars with the empty ones filled in", () => {
  const at = Date.parse("2026-12-21T14:00:00Z");
  const s = seriesOf([{ "bin(5m)": "2026-12-21 14:10:00.000", errors: "3" }, { "bin(5m)": "2026-12-21 14:00:00.000", errors: "1" }], { from: at, to: at + 899_999 })!;
  assert.deepEqual(s.bars.map((b) => b.v), [1, 0, 3]);
  assert.equal(s.label, "errors");
  assert.equal(seriesOf([{ "req.url": "/", hits: "1" }], { from: 0, to: 1 }), null);
});

test("columns are those of all rows: a row leaves out what it doesn't have", () => {
  assert.deepEqual(columnsOf([{ a: "1" }, { a: "2", b: "3" }]), ["a", "b"]);
});

test("an answer that leaves matching lines out says so; rows that aren't lines are only counted", () => {
  const rows = (n: number) => Array.from({ length: n }, () => ({ "@message": "x" })), stats = { recordsMatched: 8_280, recordsScanned: 9_000, bytesScanned: 1 };
  assert.equal(countText({ status: "Complete", rows: rows(1_000), stats }, "fields @message | limit 1000"), "1,000 of 8,280 matching lines");
  assert.equal(countText({ status: "Complete", rows: rows(1), stats }, "fields @message | stats count(*)"), "1 row");
  assert.equal(countText({ status: "Complete", rows: rows(20), stats }, "fields @message | dedup level"), "20 rows");
  assert.equal(countText({ status: "Complete", rows: rows(2), stats: { ...stats, recordsMatched: 2 } }, "fields @message"), "2 rows");
  assert.equal(countText({ status: "Complete", rows: rows(2) }, "fields @message"), "2 rows");
});
