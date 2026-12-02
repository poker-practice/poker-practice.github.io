// The offline download: every pack of the data saved in the origin-private
// file system (OPFS), checked chunk by chunk against the manifest's SHA-256s.
// Runs in the bot worker, the only place that opens these files (WebKit
// can't open one file from two workers).
//
// Layout, under the OPFS directory `offline/`:
//   started                   the player asked for the download (resume it)
//   manifest.<hash>.json      the manifest it is for (so play works offline)
//   <pack>                    a pack (<hash>.bin), written chunk by chunk
//   <pack>.chunks             one byte per chunk: 1 once that chunk checks out
// Packs are named by content, so a new manifest keeps the packs it shares
// with the old one; files no manifest needs are deleted.
import { CHUNK_BYTES, type Manifest } from './format';
import { fetchData } from './network';

import type { OfflineState, OfflineStatus } from './protocol';

const PARALLEL = 3;
const CHUNK_TIMEOUT_MS = 60000;
const RETRY_AFTER_MS = 30000;

interface Pack {
  name: string;
  size: number;
  hashes: string[];
  data: FileSystemSyncAccessHandle;
  chunks: FileSystemSyncAccessHandle;
  bits: Uint8Array;
}

const hex = (b: ArrayBuffer) => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, '0')).join('');
const isQuota = (e: unknown) => e instanceof DOMException && e.name === 'QuotaExceededError';

async function exists(dir: FileSystemDirectoryHandle, name: string): Promise<boolean> {
  try {
    await dir.getFileHandle(name);
    return true;
  } catch {
    return false;
  }
}

export class OfflineStore {
  private dir: FileSystemDirectoryHandle;
  private manifestName: string;
  private packs: Pack[] = [];
  private started = false;
  private running = false;
  private stopped: { state: OfflineState; message: string } | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private listeners: ((s: OfflineStatus) => void)[] = [];
  private dataUrl = '';
  private manifest: Manifest | null = null;
  private text = '';
  private opened = false;

  private constructor(dir: FileSystemDirectoryHandle, manifestName: string) {
    this.dir = dir;
    this.manifestName = manifestName;
  }

  /** The store, or null where OPFS sync access isn't available. */
  static async open(manifestName: string): Promise<OfflineStore | null> {
    try {
      if (typeof FileSystemSyncAccessHandle === 'undefined') return null;
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle('offline', { create: true });
      const store = new OfflineStore(dir, manifestName);
      store.started = await exists(dir, 'started');
      return store;
    } catch {
      return null;
    }
  }

  /** The saved manifest, if the download was started for this one. */
  async savedManifest(): Promise<Manifest | null> {
    try {
      const f = await (await this.dir.getFileHandle(this.manifestName)).getFile();
      return JSON.parse(await f.text()) as Manifest;
    } catch {
      return null;
    }
  }

  /** Open the packs this manifest needs (the ones already saved, or all once
   *  the download has started) and delete files no longer needed. */
  async attach(manifest: Manifest, text: string, dataUrl: string): Promise<void> {
    this.manifest = manifest;
    this.text = text;
    this.dataUrl = dataUrl;
    if (!this.started || this.opened) return;
    this.opened = true;
    try {
      await this.openPacks(manifest, text);
    } catch (e) {
      // Leave nothing half open: close what was opened, and try another time.
      for (const p of this.packs) {
        p.data.close();
        p.chunks.close();
      }
      this.packs = [];
      this.opened = false;
      throw e;
    }
  }

  private async openPacks(manifest: Manifest, text: string): Promise<void> {
    if (!(await exists(this.dir, this.manifestName))) await this.writeFile(this.manifestName, new TextEncoder().encode(text));
    const keep = new Set(['started', this.manifestName]);
    for (const p of manifest.packs) {
      keep.add(p.name);
      keep.add(`${p.name}.chunks`);
    }
    for await (const name of this.dir.keys()) {
      if (!keep.has(name)) await this.dir.removeEntry(name).catch(() => {});
    }
    for (const p of manifest.packs) {
      const data = await (await this.dir.getFileHandle(p.name, { create: true })).createSyncAccessHandle();
      let chunks: FileSystemSyncAccessHandle;
      try {
        chunks = await (await this.dir.getFileHandle(`${p.name}.chunks`, { create: true })).createSyncAccessHandle();
      } catch (e) {
        data.close();
        throw e;
      }
      const bits = new Uint8Array(p.chunks.length);
      chunks.read(bits, { at: 0 });
      // A chunk marked done but no longer in the file (cut short or
      // evicted) is downloaded again.
      const have = data.getSize();
      for (let c = 0; c < bits.length; c++) {
        if (bits[c] === 1 && Math.min((c + 1) * CHUNK_BYTES, p.size) > have) bits[c] = 0;
        else if (bits[c] !== 1) bits[c] = 0;
      }
      chunks.truncate(0);
      chunks.write(bits, { at: 0 });
      chunks.flush();
      this.packs.push({ name: p.name, size: p.size, hashes: p.chunks, data, chunks, bits });
    }
  }

  private async writeFile(name: string, bytes: Uint8Array) {
    const h = await (await this.dir.getFileHandle(name, { create: true })).createSyncAccessHandle();
    try {
      h.truncate(0);
      h.write(bytes, { at: 0 });
      h.flush();
    } finally {
      h.close();
    }
  }

  /** `length` bytes of a pack, if every chunk they fall in is saved. */
  read(name: string, offset: number, length: number): Uint8Array | null {
    const p = this.packs.find((x) => x.name === name);
    if (!p) return null;
    for (let c = Math.floor(offset / CHUNK_BYTES); c <= Math.floor((offset + length - 1) / CHUNK_BYTES); c++) {
      if (p.bits[c] !== 1) return null;
    }
    try {
      const b = new Uint8Array(length);
      return p.data.read(b, { at: offset }) === length ? b : null;
    } catch {
      return null;
    }
  }

  status(): OfflineStatus {
    let done = 0;
    let total = 0;
    for (const p of this.packs) {
      total += p.size;
      for (let c = 0; c < p.bits.length; c++) if (p.bits[c] === 1) done += Math.min(CHUNK_BYTES, p.size - c * CHUNK_BYTES);
    }
    if (!this.started) return { state: 'none', done: 0, total: 0 };
    if (total > 0 && done === total) return { state: 'complete', done, total };
    if (this.running) return { state: 'downloading', done, total };
    if (this.stopped) return { state: this.stopped.state, done, total, message: this.stopped.message };
    return { state: 'paused', done, total };
  }

  onStatus(listener: (s: OfflineStatus) => void) {
    this.listeners.push(listener);
  }

  private emit() {
    const s = this.status();
    for (const l of this.listeners) l(s);
  }

  /** Start (or resume) the download, once the manifest is attached. */
  async start(): Promise<void> {
    if (!this.manifest) throw new Error('no manifest yet');
    if (!this.started) {
      await this.writeFile('started', new Uint8Array([1]));
      this.started = true;
      await this.attach(this.manifest, this.text, this.dataUrl);
    }
    void this.run();
  }

  /** Resume a started download (on launch, and after a pause). */
  resume(): void {
    if (this.started && this.opened) void this.run();
  }

  private async run(): Promise<void> {
    if (this.running || this.status().state === 'complete') return;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    this.running = true;
    this.stopped = null;
    this.emit();
    const queue: [Pack, number][] = [];
    for (const p of this.packs) for (let c = 0; c < p.bits.length; c++) if (p.bits[c] !== 1) queue.push([p, c]);
    let failure = null as { state: OfflineState; message: string } | null;
    const lane = async () => {
      while (queue.length && !failure) {
        const [p, c] = queue.shift()!;
        try {
          await this.fetchChunk(p, c);
          this.emit();
        } catch (e) {
          failure ??= isQuota(e)
            ? { state: 'full', message: "This iPhone is out of space for the bots' data. Free up some space, then tap to try again." }
            : { state: 'paused', message: e instanceof Error ? e.message : String(e) };
        }
      }
    };
    await Promise.all(Array.from({ length: PARALLEL }, lane));
    this.running = false;
    this.stopped = failure;
    this.emit();
    // A dropped connection: try again in a while (not when out of space).
    if (failure?.state === 'paused') this.retry = setTimeout(() => this.resume(), RETRY_AFTER_MS);
  }

  private async fetchChunk(p: Pack, c: number): Promise<void> {
    const at = c * CHUNK_BYTES;
    const length = Math.min(CHUNK_BYTES, p.size - at);
    for (let attempt = 0; ; attempt++) {
      const r = await fetchData(`${this.dataUrl}packs/${p.name}?o=${at}&n=${length}`, { cache: 'no-store' }, CHUNK_TIMEOUT_MS);
      const bytes = new Uint8Array(await r.arrayBuffer());
      if (bytes.length === length && hex(await crypto.subtle.digest('SHA-256', bytes)) === p.hashes[c]) {
        p.data.write(bytes, { at });
        p.data.flush();
        p.bits[c] = 1;
        p.chunks.write(new Uint8Array([1]), { at: c });
        p.chunks.flush();
        return;
      }
      if (attempt >= 1) throw new Error("Part of the bots' data came through damaged twice.");
    }
  }
}
