// Settings that list who may call a service, not whom it calls (WEBHOOK_IGNORE_SENDER_IPS, TRUSTED_PROXIES,
// CORS_ORIGIN, ALLOWED_HOSTS). An address in one describes incoming traffic, so discovery must not draw a line to the
// resource that owns it. Pure: shared by the ECS topology (discover.ts) and the cloud map (inventory/infer.ts).
const LISTS = new Set(["WHITELIST", "BLACKLIST", "ALLOWLIST", "DENYLIST", "BLOCKLIST"]);
const RULES = new Set(["ALLOW", "ALLOWED", "DENY", "DENIED", "BLOCK", "BLOCKED", "IGNORE", "IGNORED", "TRUST", "TRUSTED", "CORS"]);
const CALLERS = new Set(["IP", "IPS", "CIDR", "CIDRS", "ORIGIN", "ORIGINS", "SENDER", "SENDERS", "PROXY", "PROXIES", "HOSTS", "DOMAIN", "DOMAINS", "LIST"]);
const PEERS = new Set(["SENDER", "SOURCE", "CLIENT"]);
const ADDRESSES = new Set(["IP", "IPS", "CIDR", "CIDRS"]);
// A name that ends in one of these names one place to call (CORS_PROXY_URL, BLOCKLIST_SERVICE_URL), unless the word
// before says it is a caller's (ALLOWED_HOST, CORS_ORIGIN_URL).
const TARGETS = new Set(["URL", "URI", "ENDPOINT", "HOST", "ADDR", "PORT"]);
const CALLERS_OWN = new Set(["ALLOWED", "TRUSTED", "CORS", "ORIGIN"]);

// Whether a variable's name marks such a list. Whole name parts only, and a rule word needs a caller word beside it:
// BLOCK_STORE_HOST and ALLOWANCE_API_HOST name real targets.
export function listsCallers(name: string): boolean {
  const parts = name.toUpperCase().split("_");
  const has = (s: Set<string>) => parts.some((p) => s.has(p));
  if (TARGETS.has(parts.at(-1)!)) return has(RULES) && CALLERS_OWN.has(parts.at(-2) ?? "");
  return has(LISTS) || (has(RULES) && has(CALLERS)) || parts.some((p, i) => PEERS.has(p) && ADDRESSES.has(parts[i + 1]));
}
