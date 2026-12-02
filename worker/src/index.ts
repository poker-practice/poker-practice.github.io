// Serves the bots' data files from R2 to the app (and to localhost while
// developing). Pieces are fetched as plain GETs with the byte range in the
// query (`?o=<offset>&n=<length>`): a 200, no CORS preflight, and cacheable
// by the browser (which keeps 200s, not 206s). Object names carry a content
// hash, so every response is immutable.

export interface Env {
  FILES: R2Bucket;
}

export const ORIGINS = ['https://poker-practice.github.io', 'http://localhost:5173', 'http://localhost:4173'];
const MAX_LENGTH = 32 << 20;
const KEY = /^v1\/(packs\/[0-9a-f]{24}\.bin|manifest\.[0-9a-f]{16}\.json)$/;

function headers(origin: string | null): Headers {
  const h = new Headers({ vary: 'Origin' });
  if (origin && ORIGINS.includes(origin)) {
    h.set('access-control-allow-origin', origin);
    h.set('access-control-expose-headers', 'content-length, etag');
  }
  return h;
}

function error(status: number, message: string, origin: string | null): Response {
  const h = headers(origin);
  h.set('content-type', 'application/json');
  h.set('cache-control', 'no-store');
  return new Response(JSON.stringify({ error: message }), { status, headers: h });
}

const isInt = (s: string | null) => s !== null && /^\d{1,12}$/.test(s);

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const origin = req.headers.get('origin');
    // Browsers send Origin on cross-origin requests: only the app's are served.
    if (origin && !ORIGINS.includes(origin)) return error(403, 'origin not allowed', null);
    if (req.method === 'OPTIONS') {
      const h = headers(origin);
      h.set('access-control-allow-methods', 'GET, HEAD');
      h.set('access-control-max-age', '86400');
      return new Response(null, { status: 204, headers: h });
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return error(405, 'method not allowed', origin);
    const url = new URL(req.url);
    const key = decodeURIComponent(url.pathname.slice(1));
    if (!KEY.test(key)) return error(404, 'no such file', origin);
    const o = url.searchParams.get('o');
    const n = url.searchParams.get('n');
    if ((o === null) !== (n === null)) return error(400, 'give both o and n, or neither', origin);
    let range: { offset: number; length: number } | undefined;
    if (o !== null) {
      if (!isInt(o) || !isInt(n)) return error(400, 'o and n must be whole numbers', origin);
      range = { offset: Number(o), length: Number(n) };
      if (range.length < 1 || range.length > MAX_LENGTH) return error(400, `n must be 1 to ${MAX_LENGTH}`, origin);
    }
    const obj = req.method === 'HEAD' ? await env.FILES.head(key) : await env.FILES.get(key, range ? { range } : undefined);
    if (!obj) return error(404, 'no such file', origin);
    if (range && range.offset + range.length > obj.size) return error(400, 'range past the end of the file', origin);
    const h = headers(origin);
    h.set('content-type', key.endsWith('.json') ? 'application/json' : 'application/octet-stream');
    h.set('cache-control', 'public, max-age=31536000, immutable');
    h.set('etag', obj.httpEtag);
    h.set('content-length', String(range ? range.length : obj.size));
    const body = req.method === 'HEAD' || !('body' in obj) ? null : (obj as R2ObjectBody).body;
    return new Response(body, { status: 200, headers: h });
  },
};
