import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyAction, createTable, endHand, startHand, type EngineState } from './game';

// Stands in for endHand.worker.ts: the tests answer for it, or make it fail.
class FakeWorker {
  static all: FakeWorker[] = [];
  asked: { id: number; state: EngineState }[] = [];
  stopped = false;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: { preventDefault(): void }) => void) | null = null;
  constructor() {
    FakeWorker.all.push(this);
  }
  postMessage(m: { id: number; state: EngineState }) {
    this.asked.push(m);
  }
  terminate() {
    this.stopped = true;
  }
  answer(i: number) {
    const { id, state } = this.asked[i];
    this.onmessage!({ data: { id, state: endHand(state) } });
  }
  fail() {
    this.onerror!({ preventDefault() {} });
  }
}

// The next player makes it $6 and is called, and then everyone folds but those
// two, who split what the blinds put in. (Hands differ from call to call.)
function toSplit(): EngineState {
  let s = startHand(createTable());
  s = applyAction(s, { type: 'raise', amount: 6 });
  s = applyAction(s, { type: 'call' });
  while (s.phase === 'betting') s = applyAction(s, { type: 'fold' });
  return s;
}

describe('endHandAway', () => {
  let client: typeof import('./endHandClient');
  beforeEach(async () => {
    FakeWorker.all = [];
    vi.stubGlobal('Worker', FakeWorker);
    vi.resetModules(); // each test starts without a worker
    client = await import('./endHandClient');
  });
  afterEach(() => vi.unstubAllGlobals());

  it('ends the hand in the worker, the same one each time', async () => {
    client.loadEndHand();
    for (const i of [0, 1]) {
      const s = toSplit();
      const done = client.endHandAway(s);
      expect(FakeWorker.all).toHaveLength(1);
      expect(FakeWorker.all[0].asked[i].state).toBe(s);
      FakeWorker.all[0].answer(i);
      expect(await done).toEqual(endHand(s));
    }
  });

  it('ends it on the page if the worker fails, and starts a new one for the next', async () => {
    const s = toSplit();
    const done = client.endHandAway(s);
    FakeWorker.all[0].fail();
    expect(await done).toEqual(endHand(s));
    expect(FakeWorker.all[0].stopped).toBe(true);

    const next = toSplit();
    const nextDone = client.endHandAway(next);
    expect(FakeWorker.all).toHaveLength(2);
    FakeWorker.all[1].answer(0);
    expect(await nextDone).toEqual(endHand(next));
  });

  it('gets over a worker that failed before it was needed', async () => {
    client.loadEndHand();
    FakeWorker.all[0].fail();
    const s = toSplit();
    const done = client.endHandAway(s);
    expect(FakeWorker.all).toHaveLength(2);
    FakeWorker.all[1].fail();
    expect(await done).toEqual(endHand(s));
  });

  it("doesn't take an earlier hand's answer for this one", async () => {
    void client.endHandAway(toSplit()); // no one waits for it any more
    const s = toSplit();
    const done = client.endHandAway(s);
    const [w] = FakeWorker.all;
    w.answer(0);
    w.answer(1);
    expect(await done).toEqual(endHand(s));
  });
});
