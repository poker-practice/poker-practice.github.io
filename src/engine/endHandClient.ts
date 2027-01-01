// The page's side of endHand.worker.ts: endHand (game.ts) without holding up
// the page. Splitting a pot before the flop means counting over a million
// boards (equity.ts), and a page that does that itself can't draw meanwhile.
import { endHand } from "./game";
import type { EngineState } from "./game";

let worker: Worker | null = null;
let requests = 0;
// What to do for the hand that's waiting if the worker fails.
let onFailure: (() => void) | null = null;

/** Have the worker ready before it's needed. */
export function loadEndHand(): Worker {
  if (!worker) {
    const w = new Worker(new URL("./endHand.worker.ts", import.meta.url), { type: "module" });
    // It didn't load, or it crashed: the next hand starts a new one.
    w.onerror = (ev) => {
      ev.preventDefault();
      w.terminate();
      worker = null;
      onFailure?.();
    };
    worker = w;
  }
  return worker;
}

/** endHand, in the worker. If that fails, the page does it. */
export async function endHandAway(state: EngineState): Promise<EngineState> {
  const ended = await new Promise<EngineState | null>((resolve) => {
    const id = ++requests;
    const w = loadEndHand();
    onFailure = () => resolve(null);
    w.onmessage = (ev: MessageEvent<{ id: number; state: EngineState }>) => {
      // Not for an earlier hand that no one waits for any more.
      if (ev.data.id === id) resolve(ev.data.state);
    };
    w.postMessage({ id, state });
  });
  return ended ?? endHand(state);
}
