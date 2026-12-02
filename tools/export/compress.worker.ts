// Compress one piece with zstd, check it decodes back, and give its CRC.
import { parentPort } from 'node:worker_threads';
import { constants, crc32, zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { ZSTD_LEVEL } from '../../src/bot/format';

parentPort!.on('message', (raw: Uint8Array) => {
  const z = zstdCompressSync(raw, { params: { [constants.ZSTD_c_compressionLevel]: ZSTD_LEVEL } });
  const back = zstdDecompressSync(z);
  if (!Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).equals(back)) throw new Error('zstd round trip failed');
  const packed = new Uint8Array(z); // own buffer, to transfer
  parentPort!.postMessage({ packed, crc: crc32(raw), raw: raw.length }, [packed.buffer]);
});
