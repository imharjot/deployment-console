// Large JSON is gzipped for a client that takes it, on a built server too (Next's own compression skips route handlers);
// small answers, event streams and answers to a POST (revealed values, new tokens) are not. Read-only.
export default async function compressionSmoke({ check, BASE }) {
  const ask = (path, encoding, init) => fetch(BASE + path, { ...init, headers: { "accept-encoding": encoding, ...init?.headers } });
  for (const path of ["/api/overview?env=staging", "/api/inventory"]) {
    const [zipped, plain] = [await ask(path, "gzip"), await ask(path, "identity")];
    const varies = (r) => /accept-encoding/i.test(r.headers.get("vary") ?? "");
    check(`compression: ${path} is gzipped only when asked, and varies on it`, zipped.headers.get("content-encoding") === "gzip" && !plain.headers.get("content-encoding") && varies(zipped) && varies(plain));
    check(`compression: ${path} reads the same either way`, JSON.stringify(Object.keys(await zipped.json())) === JSON.stringify(Object.keys(await plain.json())));
  }
  const map = await ask("/api/inventory", "gzip");
  const etag = map.headers.get("etag") ?? "";
  await map.arrayBuffer();
  check("compression: the map's ETag stays weak", etag.startsWith('W/"'), etag);
  const me = await ask("/api/me", "gzip");
  check("compression: a small answer stays plain", me.status === 200 && !me.headers.get("content-encoding"));
  const stop = new AbortController();
  const events = await ask("/api/events", "gzip", { signal: stop.signal });
  check("compression: the event stream stays plain", events.status === 200 && !events.headers.get("content-encoding"));
  stop.abort();
  const reveal = await ask("/api/services/staging/api/variables/reveal", "gzip", { method: "POST", body: "{}", headers: { "content-type": "application/json", "x-console-csrf": "1", origin: BASE } });
  check("compression: revealed variable values are never compressed", reveal.status === 200 && !reveal.headers.get("content-encoding"), `${(await reveal.arrayBuffer()).byteLength} bytes`);
}
