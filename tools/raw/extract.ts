// Unpack the release archives to plain files, checking every file against
// the release's SHA256SUMS (which lists the files inside the archives).
//   npx tsx tools/raw/extract.ts ~/poker-data/raw ~/poker-data/raw/files
import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readTar } from './tar';

const [rawDir, outDir] = process.argv.slice(2);
const sums = new Map(
  readFileSync(join(rawDir, 'SHA256SUMS'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => l.trim().split(/\s+/) as [string, string])
    .map(([h, f]) => [f, h]),
);

let bad = 0;
for (const archive of ['abstraction-g200.tar.zst', 'strategy-v1.tar.zst']) {
  console.error(`${archive}: unpacking`);
  // Synchronous writes: the archive is read no faster than the disk takes it.
  await readTar(join(rawDir, archive), (e) => {
    const out = join(outDir, e.name);
    mkdirSync(dirname(out), { recursive: true });
    const fd = openSync(out, 'w');
    const h = createHash('sha256');
    let n = 0;
    const finish = () => {
      closeSync(fd);
      const want = sums.get(e.name);
      const ok = want === h.digest('hex');
      if (!ok) bad++;
      console.error(`  ${e.name} ${e.size} bytes: ${want ? (ok ? 'ok' : 'CHECKSUM MISMATCH') : 'NOT LISTED'}`);
    };
    if (e.size === 0) finish();
    return (c) => {
      h.update(c);
      writeSync(fd, c);
      n += c.length;
      if (n === e.size) finish();
    };
  });
}
if (bad) {
  console.error(`${bad} files failed their checksums`);
  process.exit(1);
}
console.error('all files ok');
