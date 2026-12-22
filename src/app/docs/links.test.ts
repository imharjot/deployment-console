// The docs are read in the console and on GitHub: every link in them has to work in both.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { ALL_PAGES, docHref } from "./nav.ts";

const root = new URL("../../../", import.meta.url);

test("a link in the docs leads to a page of the docs, or to a file of the repository on GitHub", () => {
  const pages = new Set(ALL_PAGES.map((p) => (p.slug === "index" ? "/docs/" : `/docs/${p.slug}`)));
  let files = 0;
  for (const name of readdirSync(new URL("docs/", root)).filter((f) => f.endsWith(".md"))) {
    const text = readFileSync(new URL(`docs/${name}`, root), "utf8").replace(/```[\s\S]*?```/g, "");
    for (const [, href] of text.matchAll(/(?<!!)\[[^\]]*\]\(([^)\s]+)\)/g)) {
      const to = docHref(href);
      if (/^(https?:|mailto:|#)/.test(href)) assert.equal(to, href);
      else if (href.startsWith("../")) {
        files++;
        assert.equal(to, `https://github.com/imharjot/deployment-console/blob/master/${href.slice(3)}`);
        assert.ok(existsSync(new URL(href.slice(3).split("#")[0], root)), `${name}: ${href} is not in the repository`);
      } else assert.ok(pages.has(to.split("#")[0]), `${name}: ${href} leads to ${to}, which is no page`);
    }
  }
  assert.ok(files > 0);
});
