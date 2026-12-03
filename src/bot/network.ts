// Pieces from the network: plain GETs of the Worker (`?o=&n=`, cacheable
// 200s), each with a time limit and a couple of retries.
import type { Source } from './data';
import { DataError } from './engine';

export const DATA_URL = 'https://poker-files.odonnell-johnny.workers.dev/v1/';
const TIMEOUT_MS = 8000;
const RETRIES = 2;

const online = () => (typeof navigator === 'undefined' ? true : navigator.onLine);

/** Fetch with the time limit, retrying network failures and 5xx/429. A
 *  caller's `init.signal` stops it (no retry after that). */
export async function fetchData(url: string, init: RequestInit = {}, timeoutMs = TIMEOUT_MS): Promise<Response> {
  const stop = init.signal ?? null;
  let last = '';
  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 500 * 3 ** (attempt - 1)));
    stop?.throwIfAborted();
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    const abort = () => ctl.abort(stop?.reason);
    stop?.addEventListener('abort', abort);
    try {
      const r = await fetch(url, { ...init, signal: ctl.signal });
      // The body arrives within the time limit too.
      if (r.ok) return new Response(await r.arrayBuffer(), { status: r.status, headers: r.headers });
      if (r.status === 404) throw new DataError('missing', `The bots' data is missing (${url.split('?')[0].split('/').pop()}).`);
      last = `HTTP ${r.status}`;
      if (r.status !== 429 && r.status < 500) break;
    } catch (e) {
      if (e instanceof DataError) throw e;
      stop?.throwIfAborted();
      last = e instanceof Error ? e.message : String(e);
      if (!online()) break;
    } finally {
      clearTimeout(timer);
      stop?.removeEventListener('abort', abort);
    }
  }
  if (!online()) throw new DataError('offline', 'No internet connection.');
  throw new DataError('unreachable', `Can't reach the bots' server (${last}).`);
}

export function networkSource(base = DATA_URL): Source {
  return {
    async read(name, offset, length, opts) {
      const r = await fetchData(`${base}packs/${name}?o=${offset}&n=${length}`, { cache: opts?.reload ? 'reload' : 'default' });
      return new Uint8Array(await r.arrayBuffer());
    },
  };
}
