// Logs that agree with each other: a person's own query against the page's counts, what it may reach, a line found again by
// its link, and ranges that reach further back than the log groups do. Read-only.
import { lineHash } from "../../src/lib/log-identity.ts";

export default async function logsSmoke({ get, post, check, settled }) {
  // A person's own query, over an hour that has ended and doesn't begin or end on a whole second.
  const to = Math.floor((Date.now() - 600e3) / 1000) * 1000 + 500, from = to - 3600e3;
  const ask = (query) => post("/api/logs/insights", { env: "staging", services: ["worker"], query, start: from, end: to });
  const result = async (query) => {
    const { json } = await ask(query);
    for (const until = Date.now() + 60_000; json.id && Date.now() < until; await new Promise((r) => setTimeout(r, 500))) {
      const r = (await get(`/api/logs/insights/${json.id}`)).json;
      if (!["Scheduled", "Running"].includes(r.status)) return r;
    }
    return json;
  };
  const some = await result("fields @timestamp, @message | sort @timestamp desc | limit 5");
  check("advanced query: keeps to its own limit, and says how many lines match", some.rows?.length === 5 && some.stats?.recordsMatched > 5, some.error ?? `${some.rows?.length} of ${some.stats?.recordsMatched}`);
  const n = Number((await result("stats count(*) as n")).rows?.[0]?.n);
  const bars = await settled("/api/logs/histogram", new URLSearchParams({ env: "staging", services: "worker", from, to }));
  check("advanced query: counts what the page counts over the same range", n > 0 && n === bars.json.matched, `${n} and ${bars.json.matched}`);
  const elsewhere = ['SOURCE "/ecs/acme-production/api" | fields @message', 'fields @message | join type=left (SOURCE # x\n "/ecs/acme-production/api") on a = b'];
  check("advanced query: never reaches log groups of its own choice", (await Promise.all(elsewhere.map(ask))).every((r) => r.status === 400));

  // A link names the log group too, because several services can use one container name; older links don't.
  const page = (await get("/api/logs/tail?env=production&services=all&limit=2000")).json;
  const at = page.lines?.findLastIndex((l) => page.sources[l[1]].container === "app") ?? -1;
  if (at < 0) check("logs context: a line of a container called app", false, "none in the newest lines");
  else {
    const [ts, source, text] = page.lines[at];
    const { stream, group } = page.sources[source];
    const copy = page.lines.slice(0, at).filter((l) => l[0] === ts && l[1] === source && l[2] === text).length;
    const link = { env: "production", services: "all", stream, ts, hash: lineHash(text), copy };
    for (const [how, q] of [["with", { ...link, logGroup: group }], ["without", link]]) {
      const { status, json } = await get(`/api/logs/context?${new URLSearchParams(q)}`);
      check(`logs context: the exact line among all services, ${how} its log group`, status === 200 && json.lines[json.anchor]?.[2] === text, json.error ?? "");
    }
  }

  // The staging groups keep 7 days: an hour before that isn't a silent one.
  const old = Date.now() - 8 * 86_400e3;
  const gone = await settled("/api/logs/range", new URLSearchParams({ env: "staging", services: "api", from: old, to: old + 3600e3 }));
  check("logs over a range: lines a log group no longer keeps are named, not missing", gone.status === 200 && gone.json.lines.length === 0 && gone.json.kept?.[0]?.days === 7, JSON.stringify(gone.json.kept ?? gone.json.error));
  const early = await settled("/api/logs/range", new URLSearchParams({ env: "production", services: "all", from: "2023-12-20", to: "2024-01-05" }));
  check("logs over a range: one that begins before 2024 is read from its start", early.status === 200 && early.json.covered?.from === Date.parse("2023-12-20"), JSON.stringify(early.json.covered ?? early.json.error));
}
