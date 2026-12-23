// Docs navigation. Each entry is docs/<slug>.md in the repo (also readable on GitHub).
export const DOCS: { section: string; pages: { slug: string; title: string }[] }[] = [
  { section: "Start", pages: [
    { slug: "index", title: "Overview" },
    { slug: "quickstart", title: "Quickstart" },
    { slug: "faq", title: "Common questions" },
  ] },
  { section: "Connect", pages: [
    { slug: "connect-aws", title: "Connect AWS" },
    { slug: "discovery", title: "How discovery works" },
    { slug: "configuration", title: "Configuration" },
    { slug: "github", title: "GitHub & CI" },
  ] },
  { section: "Cloud map", pages: [
    { slug: "cloud-map", title: "Cloud map" },
    { slug: "services", title: "Supported services" },
    { slug: "permissions", title: "Permissions setup" },
    { slug: "notes", title: "Notes" },
  ] },
  { section: "Operate", pages: [
    { slug: "changes", title: "What changed" },
    { slug: "metrics", title: "Metrics" },
    { slug: "logs", title: "Logs" },
    { slug: "log-queries", title: "Log filters" },
    { slug: "dashboards", title: "Dashboards" },
    { slug: "auth", title: "Sign-in & roles" },
    { slug: "integrations", title: "Integrations" },
    { slug: "actions", title: "Actions & safety" },
    { slug: "environment-variables", title: "Environment variables" },
    { slug: "provisioning", title: "Create & scale" },
    { slug: "costs", title: "Costs & usage" },
  ] },
  { section: "Automate", pages: [
    { slug: "automation", title: "Agents & API" },
    { slug: "operations", title: "Operations reference" },
  ] },
  { section: "Run it", pages: [
    { slug: "deploy", title: "Deploy the console" },
    { slug: "security", title: "Security model" },
    { slug: "troubleshooting", title: "Troubleshooting" },
    { slug: "limitations", title: "Limitations & roadmap" },
  ] },
];

export const ALL_PAGES = DOCS.flatMap((s) => s.pages);

const REPO_FILES = "https://github.com/imharjot/deployment-console/blob/master/";

// Where a link in docs/ leads inside the console, so that one link works here and on GitHub: another page
// ("discovery.md#tags" → "/docs/discovery#tags"), or a file outside docs/, which only GitHub has ("../infra/x.yml").
export function docHref(href: string): string {
  if (href.startsWith("../")) return REPO_FILES + href.slice(3);
  const page = /^([\w-]+)\.md(#.*)?$/.exec(href);
  return page ? `/docs/${page[1] === "index" ? "" : page[1]}${page[2] ?? ""}` : href;
}
