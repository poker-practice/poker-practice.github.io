// Offline mode: every pack of the data saved in the origin-private file
// system (OPFS), checked chunk by chunk against the manifest's SHA-256s.
// Runs in the bot worker, the only place that opens these files.
//
// A browser lets one worker at a time open a file (WebKit has no shared
// mode), so the worker that has them open also holds the Web Lock
// FILES_LOCK. When another tab takes over (src/tabLock.ts), its worker opens
// the files as soon as this one lets go: on `close()`, or when the browser
// stops a worker.
//
// Layout, under the OPFS directory `offline/`:
//   started                   offline mode is on (resume the download)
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
/** Held by the worker that has the files open. */
const FILES_LOCK = 'poker-practice-files';
/** How long the first read waits for the files: a tab handing over is
 *  closing them. Past that, reads use the network until they open. */
const LOCK_WAIT_MS = 3000;
/** Opening the files again right after the lock (a stopped worker's files
 *  may still be closing). */
const OPEN_TRIES = 5;
const OPEN_RETRY_MS = 250;

const FULL = "This device is out of space for the bots' data. Free up some space, then tap Try again.";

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
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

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
  /** The packs are open (this worker holds the files). */
  private opened = false;
  /** Opening them: waiting for the lock, then opening. */
  private opening: Promise<void> | null = null;
  private waitingForLock = false;
  /** Bytes saved, counted while waiting for the lock (from the files'
   *  `.chunks`, which can be read while another worker has them open). */
  private savedBytes = 0;
  /** Lets go of FILES_LOCK. */
  private unlock: (() => void) | null = null;
  /** Stops the download, a pending open and the retry (closing). */
  private halt = new AbortController();
  private downloading: Promise<void> = Promise.resolve();

  private constructor(dir: FileSystemDirectoryHandle, manifestName: string) {
    this.dir = dir;
    this.manifestName = manifestName;
  }

  /** The store, or null where the data can't be saved: no OPFS sync access,
   *  or a private window (it has the API, but every file operation fails). */
  static async open(manifestName: string): Promise<OfflineStore | null> {
    if (typeof FileSystemSyncAccessHandle === 'undefined') return null;
    try {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle('offline', { create: true });
      // Can a file really be opened here? (Nothing is written: a full
      // device still lets offline mode be seen and turned off.)
      const probe = await (await dir.getFileHandle('.probe', { create: true })).createSyncAccessHandle();
      probe.close();
      await dir.removeEntry('.probe');
      const store = new OfflineStore(dir, manifestName);
      store.started = await exists(dir, 'started');
      // Offline mode is off: anything here is left from a turn-off cut short.
      if (!store.started) await store.clear();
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

  /** Note the manifest and, with offline mode on, open the packs it needs
   *  (deleting files no longer needed) and resume the download. Waits up to
   *  LOCK_WAIT_MS for another tab to let go of the files; if that takes
   *  longer, they open when it does. */
  async attach(manifest: Manifest, text: string, dataUrl: string): Promise<void> {
    this.manifest = manifest;
    this.text = text;
    this.dataUrl = dataUrl;
    if (!this.started || this.opened) return;
    const opening = (this.opening ??= this.openFiles().finally(() => (this.opening = null)));
    await Promise.race([opening, sleep(LOCK_WAIT_MS)]);
  }

  private async openFiles(): Promise<void> {
    const signal = this.halt.signal;
    if (!this.unlock && typeof navigator.locks !== 'undefined') {
      this.savedBytes = await this.countSaved();
      this.waitingForLock = true;
      try {
        await new Promise<void>((granted, failed) => {
          navigator.locks
            .request(FILES_LOCK, { signal }, () => {
              // Held until unlockFiles() (or the worker stops).
              return new Promise<void>((release) => {
                this.unlock = release;
                granted();
              });
            })
            .catch(failed);
        });
      } finally {
        this.waitingForLock = false;
      }
    }
    for (let attempt = 1; ; attempt++) {
      try {
        await this.openPacks(this.manifest!, this.text);
        break;
      } catch (e) {
        if (signal.aborted) throw e;
        if (attempt >= OPEN_TRIES) {
          this.unlockFiles();
          this.stopped = { state: 'paused', message: messageOf(e) };
          this.emit();
          throw e;
        }
        await sleep(OPEN_RETRY_MS);
      }
    }
    this.opened = true;
    if (signal.aborted) return; // closing: close() closes them
    this.emit();
    this.run();
  }

  private async openPacks(manifest: Manifest, text: string): Promise<void> {
    if (!(await exists(this.dir, this.manifestName))) await this.writeFile(this.manifestName, new TextEncoder().encode(text));
    const keep = new Set(['started', this.manifestName]);
    for (const p of manifest.packs) {
      keep.add(p.name);
      keep.add(`${p.name}.chunks`);
    }
    const names: string[] = [];
    for await (const name of this.dir.keys()) names.push(name);
    for (const name of names) if (!keep.has(name)) await this.dir.removeEntry(name, { recursive: true }).catch(() => {});
    // Leave nothing half open: on a failure, close what was opened.
    const open: FileSystemSyncAccessHandle[] = [];
    const handle = async (name: string) => {
      const h = await (await this.dir.getFileHandle(name, { create: true })).createSyncAccessHandle();
      open.push(h);
      return h;
    };
    try {
      const packs: Pack[] = [];
      for (const p of manifest.packs) {
        const data = await handle(p.name);
        const chunks = await handle(`${p.name}.chunks`);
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
        packs.push({ name: p.name, size: p.size, hashes: p.chunks, data, chunks, bits });
      }
      this.packs = packs;
    } catch (e) {
      for (const h of open) h.close();
      throw e;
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

  /** Bytes of the manifest's packs saved, by their `.chunks` files. */
  private async countSaved(): Promise<number> {
    let done = 0;
    for (const p of this.manifest?.packs ?? []) {
      try {
        const bits = new Uint8Array(await (await (await this.dir.getFileHandle(`${p.name}.chunks`)).getFile()).arrayBuffer());
        for (let c = 0; c < p.chunks.length; c++) if (bits[c] === 1) done += Math.min(CHUNK_BYTES, p.size - c * CHUNK_BYTES);
      } catch {
        // not started on this pack yet
      }
    }
    return done;
  }

  /** Every file in `offline/`. */
  private async clear(): Promise<void> {
    const names: string[] = [];
    for await (const name of this.dir.keys()) names.push(name);
    for (const name of names) await this.dir.removeEntry(name, { recursive: true }).catch(() => {});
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
    const total = this.manifest ? this.manifest.packs.reduce((t, p) => t + p.size, 0) : 0;
    if (!this.started) return { state: 'none', done: 0, total };
    let done = 0;
    for (const p of this.packs) {
      for (let c = 0; c < p.bits.length; c++) if (p.bits[c] === 1) done += Math.min(CHUNK_BYTES, p.size - c * CHUNK_BYTES);
    }
    if (this.opened && total > 0 && done === total) return { state: 'complete', done, total };
    if (this.running) return { state: 'downloading', done, total };
    if (this.waitingForLock) return { state: 'paused', done: this.savedBytes, total, waiting: true };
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

  /** Turn offline mode on (or resume the download), once the manifest is
   *  attached. */
  async start(): Promise<void> {
    if (!this.manifest) throw new Error('no manifest yet');
    if (!this.started) {
      await this.writeFile('started', new Uint8Array([1]));
      this.started = true;
    }
    this.stopped = null;
    if (this.opened) this.run();
    else await this.attach(this.manifest, this.text, this.dataUrl);
  }

  /** This tab stops playing: stop the download, close the files and let
   *  another tab's worker have them. */
  async close(): Promise<void> {
    await this.closeFiles();
    this.unlockFiles();
  }

  /** Turn offline mode off: stop, and delete every saved file (`started`
   *  first, so a delete cut short isn't resumed). */
  async remove(): Promise<void> {
    await this.closeFiles();
    try {
      await this.dir.removeEntry('started').catch(async (e) => {
        if (await exists(this.dir, 'started')) throw e;
      });
      this.started = false;
      this.stopped = null;
      await this.clear();
    } finally {
      this.unlockFiles();
    }
    this.emit();
  }

  /** Stop the download and a pending open, and close the packs (keeping
   *  the lock). */
  private async closeFiles(): Promise<void> {
    this.halt.abort();
    this.halt = new AbortController();
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    await this.opening?.catch(() => {});
    await this.downloading;
    for (const p of this.packs) {
      p.data.close();
      p.chunks.close();
    }
    this.packs = [];
    this.opened = false;
  }

  private unlockFiles() {
    this.unlock?.();
    this.unlock = null;
  }

  private run(): void {
    if (this.running || !this.opened || this.status().state === 'complete') return;
    this.downloading = this.download();
  }

  private async download(): Promise<void> {
    const signal = this.halt.signal;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    this.running = true;
    this.stopped = null;
    this.emit();
    const queue: [Pack, number][] = [];
    for (const p of this.packs) for (let c = 0; c < p.bits.length; c++) if (p.bits[c] !== 1) queue.push([p, c]);
    let failure = null as { state: OfflineState; message: string } | null;
    const lane = async () => {
      while (queue.length && !failure && !signal.aborted) {
        const [p, c] = queue.shift()!;
        try {
          await this.fetchChunk(p, c, signal);
          if (!signal.aborted) this.emit();
        } catch (e) {
          if (signal.aborted) return;
          failure ??= isQuota(e) ? { state: 'full', message: FULL } : { state: 'paused', message: messageOf(e) };
        }
      }
    };
    await Promise.all(Array.from({ length: PARALLEL }, lane));
    this.running = false;
    // Closing: no failure to show, nothing to try again.
    if (signal.aborted) return;
    this.stopped = failure;
    this.emit();
    // A dropped connection: try again in a while (not when out of space).
    if (failure?.state === 'paused') this.retry = setTimeout(() => this.run(), RETRY_AFTER_MS);
  }

  private async fetchChunk(p: Pack, c: number, signal: AbortSignal): Promise<void> {
    const at = c * CHUNK_BYTES;
    const length = Math.min(CHUNK_BYTES, p.size - at);
    for (let attempt = 0; ; attempt++) {
      const r = await fetchData(`${this.dataUrl}packs/${p.name}?o=${at}&n=${length}`, { cache: 'no-store', signal }, CHUNK_TIMEOUT_MS);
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
