// Build one strategy table's tree index: a record for every preflop decision
// node and every street root after it, in pre-order (= path order), with
// its base and, for street roots, its same-street portion's actions. Also
// checks the phone's way of finding a postflop node's base (rebuilding its
// street's portion from the street root) on a sample of nodes, and that the
// entries add up to the strategy file's size.
import { parentPort } from 'node:worker_threads';
import { INDEX_RECORDS, pathKey, writeIndexPiece, type IndexRecord } from '../../src/bot/format';
import { BUCKETS } from '../../src/bot/table';
import { child, expand, portionOffset, root, type Node, type Players } from '../../src/bot/tree';

export interface IndexJob {
  key: string;
  players: Players;
  stack: number;
  entries: number;
}
export interface IndexResult {
  key: string;
  pieces: Uint8Array[];
  first: string[];
  records: number;
  checked: number;
}

parentPort!.on('message', (job: IndexJob) => {
  // Bases are relative per street (in actions) until the street totals are known.
  const rel = [0, 0, 0, 0];
  const paths: string[] = [];
  const streets: number[] = [];
  const relBase: number[] = [];
  const portion: number[] = [];
  // A sample of postflop nodes to check against portionOffset.
  const samples: { root: Node; rootRel: number; rel: number; path: number[] }[] = [];
  let postflop = 0;
  const path: number[] = [];
  const go = (n: Node, parentStreet: number, streetRoot: { node: Node; rel: number; depth: number } | null) => {
    const ex = expand(n);
    const s = ex.street;
    const isRoot = s > 0 && s !== parentStreet;
    const sr = isRoot ? { node: n, rel: rel[s], depth: path.length } : streetRoot;
    let rec = -1;
    if (s === 0 || isRoot) {
      rec = paths.length;
      paths.push(pathKey(path));
      streets.push(s);
      relBase.push(rel[s]);
      portion.push(0);
    } else if (s > 0 && ++postflop % 4999 === 0 && samples.length < 150) {
      samples.push({ root: sr!.node, rootRel: sr!.rel, rel: rel[s], path: path.slice(sr!.depth) });
    }
    rel[s] += ex.acts.length;
    for (let k = 0; k < ex.acts.length; k++) {
      const c = child(n, ex, k);
      if (!c) continue;
      path.push(k);
      go(c, s, sr);
      path.pop();
    }
    if (isRoot) portion[rec] = rel[s] - relBase[rec];
  };
  go(root(job.players, job.stack), 0, null);
  const start = [0];
  for (let k = 0; k < 4; k++) start.push(start[k] + rel[k] * BUCKETS[k]);
  if (start[4] !== job.entries) throw new Error(`${job.key}: the tree has ${start[4]} entries, the file ${job.entries}`);
  for (const t of samples) {
    const got = portionOffset(t.root, t.path).offset;
    if (got !== t.rel - t.rootRel) throw new Error(`${job.key}: portion offset ${got}, expected ${t.rel - t.rootRel}`);
  }
  const pieces: Uint8Array[] = [];
  const first: string[] = [];
  for (let i = 0; i < paths.length; i += INDEX_RECORDS) {
    const recs: IndexRecord[] = [];
    for (let j = i; j < Math.min(i + INDEX_RECORDS, paths.length); j++) {
      const s = streets[j];
      recs.push({ path: paths[j], street: s, base: start[s] + relBase[j] * BUCKETS[s], portion: portion[j] });
    }
    first.push(recs[0].path);
    pieces.push(writeIndexPiece(recs));
  }
  const out: IndexResult = { key: job.key, pieces, first, records: paths.length, checked: samples.length };
  parentPort!.postMessage(out);
});
