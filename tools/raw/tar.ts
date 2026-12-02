// Stream the entries of a .tar.zst archive (the engine's release files)
// without unpacking it: Node's built-in zstd, and a minimal tar reader
// (ustar headers, regular files).
import { createReadStream } from 'node:fs';
import { createZstdDecompress } from 'node:zlib';

export interface TarEntry {
  name: string;
  size: number;
}

/** Calls `onEntry` for each file; its `onData` receives the file's bytes in
 *  order (the chunks are only valid during the call). */
export async function readTar(
  path: string,
  onEntry: (e: TarEntry) => ((chunk: Uint8Array) => void) | void,
): Promise<void> {
  const stream = createReadStream(path, { highWaterMark: 8 << 20 }).pipe(createZstdDecompress());
  let header = new Uint8Array(0);
  let left = 0; // bytes of the current file still to come
  let pad = 0; // padding after it
  let sink: ((c: Uint8Array) => void) | undefined;
  let pax: { size?: number; path?: string } = {};
  const text = (b: Uint8Array, o: number, n: number) => new TextDecoder().decode(b.subarray(o, o + n)).replace(/\0.*$/s, '');
  for await (const buf of stream as AsyncIterable<Buffer>) {
    let chunk: Uint8Array = buf;
    while (chunk.length) {
      if (left > 0) {
        const n = Math.min(left, chunk.length);
        sink?.(chunk.subarray(0, n));
        left -= n;
        chunk = chunk.subarray(n);
        continue;
      }
      if (pad > 0) {
        const n = Math.min(pad, chunk.length);
        pad -= n;
        chunk = chunk.subarray(n);
        continue;
      }
      const need = 512 - header.length;
      const take = chunk.subarray(0, need);
      const h = new Uint8Array(header.length + take.length);
      h.set(header);
      h.set(take, header.length);
      header = h;
      chunk = chunk.subarray(take.length);
      if (header.length < 512) break;
      const hdr = header;
      header = new Uint8Array(0);
      if (hdr.every((x) => x === 0)) continue; // end-of-archive blocks
      let name = (text(hdr, 345, 155) ? text(hdr, 345, 155) + '/' : '') + text(hdr, 0, 100);
      // Sizes past 8 GB are base-256 (GNU): the top bit of the field is set.
      let size = 0;
      if (hdr[124] & 0x80) {
        for (let i = 125; i < 136; i++) size = size * 256 + hdr[i];
      } else {
        size = parseInt(text(hdr, 124, 12).trim() || '0', 8);
      }
      if (pax.size !== undefined) size = pax.size;
      if (pax.path !== undefined) name = pax.path;
      const type = String.fromCharCode(hdr[156] || 48);
      left = size;
      pad = (512 - (size % 512)) % 512;
      if (type === 'x') {
        // A pax header for the next entry: "len key=value\n" records.
        const parts: Uint8Array[] = [];
        const n = size;
        sink = (c) => {
          parts.push(c.slice());
          if (parts.reduce((t, p) => t + p.length, 0) === n) {
            for (const rec of Buffer.concat(parts).toString().split('\n')) {
              const m = rec.match(/^\d+ (\w+)=(.*)$/);
              if (m?.[1] === 'size') pax.size = Number(m[2]);
              if (m?.[1] === 'path') pax.path = m[2];
            }
          }
        };
        continue;
      }
      pax = {};
      sink = type === '0' ? onEntry({ name, size }) || undefined : undefined;
    }
  }
}
