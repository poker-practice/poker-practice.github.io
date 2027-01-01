// endHand (game.ts) off the page's thread. endHandClient.ts talks to it.
import { endHand } from "./game";
import type { EngineState } from "./game";

self.onmessage = (ev: MessageEvent<{ id: number; state: EngineState }>) => {
  const { id, state } = ev.data;
  self.postMessage({ id, state: endHand(state) });
};
