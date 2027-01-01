// The bots' worker: the TypeScript engine, the WebAssembly solver and the
// data reader, off the main thread (client.ts talks to it).
import wasmUrl from './generated/live_solver.wasm?url';
import { parseCard } from './cards';
import { CorruptPiece, ExportData, type Source } from './data';
import { DataError, decide, type Solvers } from './engine';
import type { Manifest } from './format';
import { LiveSolver } from './live';
import { fetchData, networkSource } from './network';
import { OfflineStore } from './offline';
import type { ErrorKind, OfflineEvent, Reply, Request, WireView } from './protocol';
import type { View } from './replay';
import { fnv1a64 } from './rng';
import { timeTurn } from './turn-time';

const post = (m: Reply | OfflineEvent) => (self as DedicatedWorkerGlobalScope).postMessage(m);

let dataUrl = '';
let manifestName = '';
let data: Promise<ExportData> | null = null;
let store: Promise<OfflineStore | null> | null = null;

function getStore(): Promise<OfflineStore | null> {
  if (!store) {
    store = OfflineStore.open(manifestName).then((st) => {
      st?.onStatus((status) => post({ event: 'offline', status }));
      return st;
    });
  }
  return store;
}

// The manifest (saved with the offline download, else from the network)
// and pieces: saved ones first, the rest from the network.
function getData(): Promise<ExportData> {
  if (!data) {
    data = (async () => {
      const st = await getStore();
      let manifest = st ? await st.savedManifest() : null;
      let text: string;
      if (manifest) text = JSON.stringify(manifest);
      else {
        text = await (await fetchData(`${dataUrl}${manifestName}`)).text();
        manifest = JSON.parse(text) as Manifest;
      }
      const net = networkSource(dataUrl);
      let source: Source = net;
      if (st) {
        // With offline mode on, open the saved files and resume the
        // download. A tab handing over may still have them open: then they
        // open when it lets go, and reads use the network meanwhile.
        await st.attach(manifest, text, dataUrl).catch(() => {});
        source = {
          async read(name, offset, length, opts) {
            const saved = opts?.reload ? null : st.read(name, offset, length);
            return saved ?? net.read(name, offset, length, opts);
          },
        };
      }
      return new ExportData(manifest, source);
    })();
    // A failed load is tried again on the next request.
    data.catch(() => (data = null));
  }
  return data;
}

async function loadSolver(): Promise<LiveSolver> {
  try {
    const { instance } = await WebAssembly.instantiateStreaming(fetch(wasmUrl), {});
    return new LiveSolver(instance);
  } catch {
    const bytes = await (await fetch(wasmUrl)).arrayBuffer();
    return new LiveSolver((await WebAssembly.instantiate(bytes, {})).instance);
  }
}

let solver: Promise<LiveSolver> | null = null;
const solvers: Solvers = {
  get() {
    if (!solver) {
      solver = loadSolver();
      solver.catch(() => (solver = null));
    }
    return solver;
  },
  reset() {
    solver = null;
  },
};

/** Lets the worker's other messages in (without a timer's delay). */
function breathe(): Promise<void> {
  return new Promise((done) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      done();
    };
    port2.postMessage(null);
  });
}

function view(w: WireView): View {
  return {
    bot: w.bot,
    button: w.button,
    stacks: w.stacks,
    hole: [parseCard(w.hole[0]), parseCard(w.hole[1])],
    board: w.board.map(parseCard),
    actions: w.actions,
    seed: fnv1a64(w.handId),
    human: w.human,
  };
}

function failure(e: unknown): { kind: ErrorKind; message: string } {
  if (e instanceof DataError) return { kind: e.kind, message: e.message };
  if (e instanceof CorruptPiece) return { kind: 'corrupt', message: "The bots' data came through damaged." };
  return { kind: 'bug', message: e instanceof Error ? e.message : String(e) };
}

self.onmessage = async (ev: MessageEvent<Request>) => {
  const m = ev.data;
  try {
    switch (m.kind) {
      case 'init':
        dataUrl = m.dataUrl;
        manifestName = m.manifest;
        void getData().catch(() => {});
        post({ id: m.id, ok: true });
        return;
      case 'decide': {
        const t0 = performance.now();
        const d = await decide(view(m.view), await getData(), solvers, { liveTurn: m.settings.liveTurn, pause: breathe });
        post({ id: m.id, ok: true, action: d.action, live: d.live, liveError: d.liveError, ms: performance.now() - t0 });
        return;
      }
      case 'warm': {
        // The board's card groups (one row for every bot), and the solver
        // if this street may be solved live.
        const d = await getData();
        if (m.board.length >= 3) await d.groups(m.board.map(parseCard));
        if (m.solver) await solvers.get();
        post({ id: m.id, ok: true });
        return;
      }
      case 'timeTurn': {
        // On a solver of its own: the bots' keeps the solves of the hand
        // being played.
        const turnTimes = await timeTurn(await loadSolver(), breathe);
        post({ id: m.id, ok: true, turnTimes });
        return;
      }
      case 'offlineStatus': {
        const st = await getStore();
        if (!st) {
          post({ id: m.id, ok: true, offline: { state: 'unsupported', done: 0, total: 0 } });
          return;
        }
        // Opens a started download's files (and resumes it).
        await getData().catch(() => {});
        post({ id: m.id, ok: true, offline: st.status() });
        return;
      }
      case 'startDownload': {
        const st = await getStore();
        if (!st) throw new Error("This browser can't save the bots' data.");
        await getData();
        await st.start();
        post({ id: m.id, ok: true, offline: st.status() });
        return;
      }
      case 'stopOffline': {
        const st = await getStore();
        if (st) await st.remove();
        post({ id: m.id, ok: true, offline: st ? st.status() : { state: 'unsupported', done: 0, total: 0 } });
        return;
      }
      case 'shutdown': {
        // Let go of the saved files (not opening them just to close them).
        const st = store ? await store : null;
        await st?.close();
        post({ id: m.id, ok: true });
        return;
      }
    }
  } catch (e) {
    post({ id: m.id, ok: false, error: failure(e) });
  }
};
