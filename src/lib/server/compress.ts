// Gzip for the API's JSON. Next's own compression skips every route handler (it stores their Content-Type as a list, and
// the middleware only recognises a string), and a load balancer doesn't compress either, so handle() (http.ts) does it.
// No "server-only" import: `node --test` runs this file directly.
import { promisify } from "node:util";
import { gzip } from "node:zlib";

const MIN_BYTES = 1024; // below this the headers cost more than gzip saves
const gzipAsync = promisify(gzip); // on zlib's thread pool: a 400 KB map takes about 4 ms and never blocks a request

// Whether an Accept-Encoding header takes gzip: listed (or "*") and not refused with q=0.
export function acceptsGzip(header: string | null): boolean {
  return (header ?? "").split(",").some((part) => {
    const [name, ...params] = part.trim().toLowerCase().split(";");
    return (name.trim() === "gzip" || name.trim() === "*") && !params.some((p) => /^\s*q\s*=\s*0(\.0*)?\s*$/.test(p));
  });
}

// The answer to one request, gzipped when it is JSON over 1 KB and the client takes gzip. Event streams, downloads and
// answers already encoded or marked `no-transform` pass through untouched, and so does everything but a GET: revealed
// values, new tokens, recovery codes and invite links are only ever answers to a POST, and compressing a secret next to
// text someone else chose can leak it through the size. Route handlers build JSON in one piece (NextResponse.json), so
// reading it here buffers nothing that would have streamed.
export async function compressed(method: string, acceptEncoding: string | null, res: Response): Promise<Response> {
  const h = res.headers;
  const json = /^application\/json\b/i.test(h.get("content-type") ?? "");
  if (method !== "GET" || !json || h.has("content-encoding") || h.has("content-disposition") || /\bno-transform\b/i.test(h.get("cache-control") ?? "")) return res;
  if (!/\baccept-encoding\b/i.test(h.get("vary") ?? "")) h.append("Vary", "Accept-Encoding");
  if (!acceptsGzip(acceptEncoding)) return res;
  const plain = Buffer.from(await res.arrayBuffer());
  const init = { status: res.status, statusText: res.statusText, headers: h };
  if (plain.length < MIN_BYTES) return new Response(plain, init);
  h.set("Content-Encoding", "gzip");
  h.delete("Content-Length");
  return new Response(await gzipAsync(plain), init);
}
