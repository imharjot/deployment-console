// Which API answers must never be compressed. Next gzips every route handler's answer on its own (since 16.4.6), except one
// whose Cache-Control says `no-transform`; handle() (http.ts) passes each answer through here to say it. Setting
// Content-Encoding ourselves doesn't work: Next drops that header from route handlers (since 16.4.5).
// No "server-only" import: `node --test` runs this file directly.

// Everything but a GET stays plain: revealed values, new tokens, recovery codes and invite links are only ever answers to a
// POST, and compressing a secret next to text someone else chose can leak it through the size (BREACH).
export function keepSecretsPlain(method: string, res: Response): Response {
  const cache = res.headers.get("cache-control");
  if (method !== "GET" && !/\bno-transform\b/i.test(cache ?? "")) res.headers.set("Cache-Control", cache ? `${cache}, no-transform` : "no-transform");
  return res;
}
