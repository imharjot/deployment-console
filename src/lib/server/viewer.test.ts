// What someone who may only read gets from the server, on the simulated account: every button of the Overview, the panel,
// the incident view, the Variables tab and Create & scale comes switched off, with the role it needs. The UI only draws it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

const at = (m: string) => JSON.stringify(new URL(m, import.meta.url).href);
const scenario = `
const { overview } = await import(${at("./console.ts")});
const { applyPerms } = await import(${at("./identity.ts")});
const { listVars } = await import(${at("./envvars.ts")});
const { provisionInfo } = await import(${at("./provision.ts")});
const ask = async (role, env) => {
  const user = { id: role, email: role + "@acme.example", role };
  const o = await applyPerms(await overview(env), user);
  const actions = [...o.services, ...o.infra].flatMap((r) => r.actions);
  const v = await listVars(env, "worker", user), p = await provisionInfo(env, user);
  return { on: actions.filter((a) => a.enabled).length, why: [...new Set(actions.map((a) => a.why))], vars: [v.canReveal, v.revealWhy, v.canEdit, v.editWhy], can: [p.can.provision, p.can.act] };
};
console.log(JSON.stringify({ viewer: await ask("viewer", "staging"), developer: await ask("developer", "production"), admin: await ask("admin", "staging") }));
process.exit(0);`;

type Seen = { on: number; why: string[]; vars: [boolean, string?, boolean?, string?]; can: [boolean, boolean] };

test("a viewer is offered nothing, and told which role it takes", () => {
  const out = execFileSync(process.execPath, ["--conditions=react-server", "--no-warnings", "--input-type=module", "-e", scenario], {
    encoding: "utf8", env: { ...process.env, CONSOLE_SOURCE: "mock", CONSOLE_SQLITE_PATH: ":memory:", DATABASE_URL: "", CONSOLE_CONFIG: "", AUTH_MODE: "dev" }, timeout: 120_000,
  });
  const o = JSON.parse(out.trim().split("\n").pop()!) as Record<"viewer" | "developer" | "admin", Seen>;
  assert.deepEqual(o.viewer.on, 0);
  assert.deepEqual(o.viewer.why.sort(), ["needs developer role", "needs operator role"]);
  assert.deepEqual(o.viewer.vars, [false, "needs developer role", false, "needs developer role"]);
  assert.deepEqual(o.viewer.can, [false, false]);
  assert.deepEqual([o.developer.on, o.developer.vars[2], o.developer.vars[3]], [0, false, "needs operator role"], "the same for a developer on a protected environment");
  assert.ok(o.admin.on > 3 && o.admin.vars[0]);
});
