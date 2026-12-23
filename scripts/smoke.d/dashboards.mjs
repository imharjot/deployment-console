// Dashboards (docs/dashboards.md): the list with its built-in templates, a create → update → stale update → delete
// round trip on a private dashboard of the smoke user, and the 30 days widgets and saved filters take. The pages render.
export default async function dashboardsSmoke({ get, post, call, check, BASE }) {
  const list = await get("/api/dashboards");
  check("dashboards: list with the built-in templates", list.status === 200 && Array.isArray(list.json.dashboards) && list.json.templates?.length === 2, `${list.json.templates?.length} templates`);

  const incident = list.json.templates?.find((t) => t.id === "incident");
  check("dashboards: the incident template is about issues, and has no list of its own for alarms", incident?.widgets.map((w) => w.type).sort().join() === "activity,approvals,ci-failures,issues", incident?.widgets.map((w) => w.type).join());

  const made = await post("/api/dashboards", { name: "smoke dashboard" });
  const d = made.json.dashboard;
  check("dashboards: create", made.status === 201 && typeof d?.id === "string" && d.version === 1, made.json.error ?? "");
  if (d?.id) {
    const url = `/api/dashboards/${encodeURIComponent(d.id)}`;
    const renamed = await call("PATCH", url, { version: 1, name: "smoke dashboard (renamed)" });
    check("dashboards: update at the version read", renamed.status === 200 && renamed.json.dashboard?.version === 2, renamed.json.error ?? "");
    const stale = await call("PATCH", url, { version: 1, name: "smoke dashboard (stale)" });
    check("dashboards: an update from a stale version is refused", stale.status === 409 && stale.json.code === "version_conflict", `${stale.status} ${stale.json.error ?? ""}`);
    check("dashboards: delete", (await call("DELETE", url)).status === 200 && (await get(url)).status === 404);
  }

  // Widgets take the ranges their pages take: 30 days, and not a minute more.
  const month = [{ id: "r", type: "requests", w: 12, h: 2, config: { env: "production", minutes: 43_200 } }, { id: "i", type: "issues", w: 12, h: 3, config: { show: "blocks" } }];
  const wide = await post("/api/dashboards", { name: "smoke dashboard (30 days)", widgets: month });
  check("dashboards: requests over 30 days, and issues as blocks", wide.status === 201, wide.json.error ?? "");
  if (wide.json.dashboard?.id) await call("DELETE", `/api/dashboards/${encodeURIComponent(wide.json.dashboard.id)}`);
  const query = (minutes) => post("/api/saved", { kind: "log-query", name: "smoke filter", payload: { env: "staging", services: ["api"], query: "level:error", minutes } });
  const kept = await query(43_200);
  check("saved log filters keep up to 30 days", kept.status === 201 && (await query(43_201)).status === 400, kept.json.error ?? "");
  if (kept.json.item?.id) await call("DELETE", `/api/saved/${encodeURIComponent(kept.json.item.id)}`);

  for (const p of ["/dashboards", "/incident"]) check(`dashboards: page ${p}`, (await fetch(BASE + p)).status === 200);
}
