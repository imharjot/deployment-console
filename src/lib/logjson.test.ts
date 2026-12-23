import assert from "node:assert/strict";
import { test } from "node:test";
import { jsonText, layOut, parseJson } from "./logjson.ts";

const LINE = '{"level":"info","orderId":7215489345123456789,"t":-1766411111123456789,"n":1.5,"took":12.345678091049194,"list":[7215489345123456789,"7215489345123456789"],"o":{"id":99999999999999999999}}';

test("numbers too long for a double keep their digits; every other value is what JSON.parse makes of it", () => {
  const o = parseJson(LINE) as Record<string, unknown>;
  assert.equal(String(o.orderId), "7215489345123456789");
  assert.equal(String(o.t), "-1766411111123456789");
  assert.equal(o.n, 1.5);
  assert.equal(o.took, 12.345678091049194, "all the digits a double has are no reason to treat it differently");
  assert.equal(jsonText(o.list), '[7215489345123456789,"7215489345123456789"]', "a text stays a text");
  assert.equal(jsonText(o), LINE);
  assert.deepEqual(parseJson('{"a":[1,"x\\"1234567890123456789",null]}'), { a: [1, 'x"1234567890123456789', null] });
  assert.throws(() => parseJson('{"a":12345678901234567890'), SyntaxError);
});

test("a line laid out over several lines holds the same characters", () => {
  assert.equal(layOut('{"a":1.50,"id":7215489345123456789,"e":{},"l":[],"o":{"k":[true, "x: {1, 2}"]},"u":"\\u00e9 \\"q\\""}'), [
    "{", '  "a": 1.50,', '  "id": 7215489345123456789,', '  "e": {},', '  "l": [],', '  "o": {', '    "k": [', "      true,", '      "x: {1, 2}"', "    ]", "  },", '  "u": "\\u00e9 \\"q\\""', "}",
  ].join("\n"));
  assert.equal(layOut("{not json"), undefined);
  assert.equal(layOut("text"), undefined);
});
