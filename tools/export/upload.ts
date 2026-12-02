// Upload an export (tools/export/export.ts) to the R2 bucket, through the
// Worker's package's pinned Wrangler and the owner's Wrangler login. Packs
// already there (same size, asked through the Worker) are skipped; the
// manifest goes last, so it never names a pack that isn't up yet.
//
//   npx tsx tools/export/upload.ts ~/poker-data/v1
import { spawnSync } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const WORKER = 'https://poker-files.odonnell-johnny.workers.dev';
const BUCKET = 'poker-practice';
const dir = process.argv[2];
const workerDir = new URL('../../worker/', import.meta.url).pathname;

async function remoteSize(key: string): Promise<number | null> {
  const r = await fetch(`${WORKER}/${key}`, { method: 'HEAD' });
  return r.ok ? Number(r.headers.get('content-length')) : null;
}

function put(key: string, file: string, type: string) {
  const r = spawnSync('npx', ['wrangler', 'r2', 'object', 'put', `${BUCKET}/${key}`, `--file=${file}`, `--content-type=${type}`, '--remote'], {
    cwd: workerDir,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  if (r.status !== 0) throw new Error(`upload of ${key} failed`);
}

const packs = readdirSync(join(dir, 'packs')).filter((f) => f.endsWith('.bin'));
const manifests = readdirSync(dir).filter((f) => f.startsWith('manifest.'));
if (manifests.length !== 1) throw new Error(`expected one manifest in ${dir}`);
let sent = 0;
for (const [i, name] of packs.entries()) {
  const file = join(dir, 'packs', name);
  const size = statSync(file).size;
  const key = `v1/packs/${name}`;
  if ((await remoteSize(key)) === size) {
    console.error(`[${i + 1}/${packs.length}] ${name}: already there`);
    continue;
  }
  const t0 = Date.now();
  put(key, file, 'application/octet-stream');
  const s = (Date.now() - t0) / 1000;
  sent += size;
  console.error(`[${i + 1}/${packs.length}] ${name}: ${(size / 1e6).toFixed(0)} MB in ${s.toFixed(0)} s (${(size / 1e6 / s).toFixed(1)} MB/s)`);
}
const m = manifests[0];
put(`v1/${m}`, join(dir, m), 'application/json');
const check = await remoteSize(`v1/${m}`);
console.error(`${m}: ${check === statSync(join(dir, m)).size ? 'up' : 'NOT VISIBLE YET'}; ${(sent / 1e9).toFixed(2)} GB sent`);
