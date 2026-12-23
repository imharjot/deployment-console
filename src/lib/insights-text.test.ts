import assert from "node:assert/strict";
import { test } from "node:test";
import { commandsIn } from "./insights-text.ts";

const words = (text: string) => commandsIn(text).map((c) => c.word);

test("a query is cut at the bars between its commands, wherever the lines break", () => {
  assert.deepEqual(words("fields @timestamp, @message | filter a = 1\n| stats count(*) by bin(5m)|limit 5"), ["fields", "filter", "stats", "limit"]);
  assert.deepEqual(words("\n  # a | comment\n| sort @timestamp desc # not | this\n"), ["sort"]);
});

test("a bar inside quotes, a regular expression or a comment is no end", () => {
  assert.deepEqual(words("filter @message like /a|b \\/ | c/ | limit 1"), ["filter", "limit"]);
  assert.deepEqual(words("filter @message =~ /a | b/ and x = \"p | q\" and y = 'r | s' and `t | u` = 1 | limit 1"), ["filter", "limit"]);
  assert.deepEqual(words("parse @message /(?<a>x|y)/ | parse @message \"* | *\" as b, c | limit 1"), ["parse", "parse", "limit"]);
  assert.deepEqual(words("filter @message like [/a | b/, /c/] | limit 1"), ["filter", "limit"]);
});

test("a division and an apostrophe hide nothing behind them", () => {
  assert.deepEqual(words("stats sum(a) / 60 as x, sum(b) / 60 as y | where x"), ["stats", "where"]);
  assert.deepEqual(words("filter a = 'it\n| limit 1"), ["filter", "limit"]);
});

test("where at the start of a line begins a command without a bar", () => {
  const text = "fields @message\nwhere timeout\n| limit 5";
  assert.deepEqual(commandsIn(text).map((c) => text.slice(c.at, c.end)), ["fields @message\n", "where timeout", " limit 5"]);
});
