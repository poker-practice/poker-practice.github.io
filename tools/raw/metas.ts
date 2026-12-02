// Print every strategy's meta.json from the release archive, as one JSON
// object keyed by table ("6p-s200": {...}).
import { readTar } from './tar';

const metas: Record<string, unknown> = {};
const sizes: Record<string, number> = {};
await readTar(process.argv[2], (e) => {
  const m = e.name.match(/strategies\/v1\/([^/]+)\/(meta\.json|strategy\.u8)$/);
  if (!m) return;
  if (m[2] === 'strategy.u8') {
    sizes[m[1]] = e.size;
    return;
  }
  const parts: Uint8Array[] = [];
  return (c) => {
    parts.push(c.slice());
    if (parts.reduce((t, p) => t + p.length, 0) === e.size) metas[m[1]] = JSON.parse(Buffer.concat(parts).toString());
  };
});
for (const k of Object.keys(metas)) (metas[k] as { bytes?: number }).bytes = sizes[k];
console.log(JSON.stringify(metas, null, 1));
