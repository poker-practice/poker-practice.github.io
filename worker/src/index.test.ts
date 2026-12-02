import { describe, expect, it } from 'vitest';
import worker, { type Env } from './index';

const PACK = 'v1/packs/0123456789abcdef01234567.bin';
const MANIFEST = 'v1/manifest.0123456789abcdef.json';
const files: Record<string, Uint8Array> = {
  [PACK]: Uint8Array.from({ length: 1000 }, (_, i) => i & 255),
  [MANIFEST]: new TextEncoder().encode('{"format":1}'),
};

/** Enough of an R2 bucket for the handler. */
const env = {
  FILES: {
    async head(key: string) {
      const b = files[key];
      return b ? { size: b.length, httpEtag: `"${key.length}"` } : null;
    },
    async get(key: string, opts?: { range?: { offset: number; length: number } }) {
      const b = files[key];
      if (!b) return null;
      const r = opts?.range;
      const part = r ? b.slice(r.offset, r.offset + r.length) : b;
      return { size: b.length, httpEtag: `"${key.length}"`, body: new Response(part).body };
    },
  },
} as unknown as Env;

const APP = 'https://poker-practice.github.io';
const call = (path: string, init: RequestInit & { origin?: string } = {}) =>
  worker.fetch(new Request(`https://poker-files.example.workers.dev/${path}`, { ...init, headers: init.origin ? { origin: init.origin } : {} }) as never, env);

describe('the data Worker', () => {
  it('serves a byte range as a cacheable 200 with CORS for the app', async () => {
    const r = await call(`${PACK}?o=10&n=5`, { origin: APP });
    expect(r.status).toBe(200);
    expect([...new Uint8Array(await r.arrayBuffer())]).toEqual([10, 11, 12, 13, 14]);
    expect(r.headers.get('access-control-allow-origin')).toBe(APP);
    expect(r.headers.get('vary')).toBe('Origin');
    expect(r.headers.get('cache-control')).toContain('immutable');
    expect(r.headers.get('content-length')).toBe('5');
  });

  it('serves whole files, and HEAD', async () => {
    const r = await call(MANIFEST, { origin: 'http://localhost:5173' });
    expect(await r.text()).toBe('{"format":1}');
    expect(r.headers.get('content-type')).toBe('application/json');
    const h = await call(PACK, { method: 'HEAD' });
    expect(h.status).toBe(200);
    expect(h.headers.get('content-length')).toBe('1000');
  });

  it('refuses other sites, bad ranges and unknown files, in JSON with CORS', async () => {
    expect((await call(PACK, { origin: 'https://evil.example' })).status).toBe(403);
    for (const [path, status] of [
      [`${PACK}?o=10`, 400],
      [`${PACK}?o=-1&n=5`, 400],
      [`${PACK}?o=0&n=0`, 400],
      [`${PACK}?o=999&n=5`, 400],
      ['v1/packs/ffffffffffffffffffffffff.bin', 404],
      ['v1/../secret', 404],
      ['other.txt', 404],
    ] as const) {
      const r = await call(path, { origin: APP });
      expect(r.status, path).toBe(status);
      expect(r.headers.get('access-control-allow-origin')).toBe(APP);
      expect((await r.json()) as object).toHaveProperty('error');
    }
    expect((await call(PACK, { method: 'POST' })).status).toBe(405);
  });
});
