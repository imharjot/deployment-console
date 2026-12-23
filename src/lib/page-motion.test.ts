// Opening a page shows it at once: nothing on it fades, slides or grows into place. Motion is for what the reader opened
// (panels, menus, tips: inside AnimatePresence) and for rows that just arrived (Row in components/motion.tsx). Read from
// the source, because one wrapper such as a template.tsx brings the motion back on every page under it.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import ts from "typescript";

const src = fileURLToPath(new URL("../", import.meta.url));
const files = (dir: string) => readdirSync(`${src}${dir}`, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".tsx")).map((f) => `${dir}/${f}`);

// "file:line" of every motion element that starts from another look the moment its page mounts: `initial` is an object
// and no AnimatePresence decides when it comes and goes.
function entrances(file: string): string[] {
  const code = ts.createSourceFile(file, readFileSync(`${src}${file}`, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: string[] = [];
  const visit = (n: ts.Node, presence: boolean) => {
    const tag = ts.isJsxElement(n) ? n.openingElement : ts.isJsxSelfClosingElement(n) ? n : undefined;
    const name = tag?.tagName.getText();
    if (tag && !presence && name?.startsWith("motion.")) {
      for (const a of tag.attributes.properties) {
        if (!ts.isJsxAttribute(a) || a.name.getText() !== "initial" || !a.initializer || !ts.isJsxExpression(a.initializer)) continue;
        if (a.initializer.expression?.kind !== ts.SyntaxKind.FalseKeyword) found.push(`${file}:${code.getLineAndCharacterOfPosition(a.getStart()).line + 1}`);
      }
    }
    ts.forEachChild(n, (c) => visit(c, presence || name === "AnimatePresence"));
  };
  visit(code, false);
  return found;
}

test("no page, and no chart or card on it, animates in", () => {
  assert.deepEqual(files("app").filter((f) => f.endsWith("/template.tsx")), [], "a template.tsx mounts again on every visit");
  const pages = [...files("app"), ...files("components/overview"), ...files("components/dashboards"), "components/charts.tsx"];
  assert.deepEqual(pages.flatMap(entrances), []);
});
