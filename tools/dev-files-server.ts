// The data Worker's protocol (worker/src/index.ts) served from a local
// export, for development and browser tests without Cloudflare:
//
//   npx tsx tools/dev-files-server.ts ~/poker-data/v1 [--port 8788] [--latency 80]
//   VITE_DATA_URL=http://localhost:8788/v1/ npm run dev
//
// --latency adds that many milliseconds to every answer. POST /block and
// POST /unblock make every data request fail (as with no connection).
import { createReadStream, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

const args = process.argv.slice(2);
const dir = args[0];
const opt = (name: string, d: number) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? Number(args[i + 1]) : d;
};
const port = opt('port', 8788);
const latency = opt('latency', 0);
const KEY = /^v1\/(packs\/[0-9a-f]{24}\.bin|manifest\.[0-9a-f]{16}\.json)$/;
let blocked = false;

createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  res.setHeader('access-control-allow-origin', '*');
  if (req.method === 'POST' && (url.pathname === '/block' || url.pathname === '/unblock')) {
    blocked = url.pathname === '/block';
    res.end(blocked ? 'blocked\n' : 'unblocked\n');
    return;
  }
  setTimeout(() => {
    if (blocked) {
      req.socket.destroy();
      return;
    }
    const key = url.pathname.slice(1);
    const fail = (status: number, error: string) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error }));
    };
    if (!KEY.test(key)) return fail(404, 'no such file');
    const file = join(dir, key.slice(3));
    let size: number;
    try {
      size = statSync(file).size;
    } catch {
      return fail(404, 'no such file');
    }
    const o = url.searchParams.get('o');
    const n = url.searchParams.get('n');
    let start = 0;
    let length = size;
    if (o !== null || n !== null) {
      start = Number(o);
      length = Number(n);
      if (!Number.isInteger(start) || !Number.isInteger(length) || start < 0 || length < 1 || start + length > size) return fail(400, 'bad range');
    }
    res.writeHead(200, {
      'content-type': key.endsWith('.json') ? 'application/json' : 'application/octet-stream',
      'content-length': length,
      'cache-control': 'no-store',
    });
    if (req.method === 'HEAD') return res.end();
    createReadStream(file, { start, end: start + length - 1 }).pipe(res);
  }, latency);
}).listen(port, () => console.error(`serving ${dir} at http://localhost:${port}/v1/ (latency ${latency} ms)`));
