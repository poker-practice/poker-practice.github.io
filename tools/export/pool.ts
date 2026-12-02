// A small worker_threads pool: tasks in, results out, any order.
import { Worker } from 'node:worker_threads';

export class Pool<I, O> {
  private idle: Worker[] = [];
  private queue: { input: I; transfer: ArrayBuffer[]; resolve: (o: O) => void; reject: (e: unknown) => void }[] = [];
  private busy = new Map<Worker, { resolve: (o: O) => void; reject: (e: unknown) => void }>();
  private workers: Worker[] = [];

  constructor(file: URL, size: number) {
    for (let i = 0; i < size; i++) {
      // Workers run TypeScript through tsx, like the main script.
      const w = new Worker(file, { execArgv: ['--import', 'tsx'] });
      w.on('message', (o: O) => {
        this.busy.get(w)!.resolve(o);
        this.busy.delete(w);
        this.release(w);
      });
      w.on('error', (e) => {
        this.busy.get(w)?.reject(e);
        this.busy.delete(w);
      });
      this.workers.push(w);
      this.idle.push(w);
    }
  }

  run(input: I, transfer: ArrayBuffer[] = []): Promise<O> {
    return new Promise((resolve, reject) => {
      this.queue.push({ input, transfer, resolve, reject });
      this.pump();
    });
  }

  private release(w: Worker) {
    this.idle.push(w);
    this.pump();
  }

  private pump() {
    while (this.idle.length && this.queue.length) {
      const w = this.idle.pop()!;
      const t = this.queue.shift()!;
      this.busy.set(w, t);
      w.postMessage(t.input, t.transfer);
    }
  }

  async close() {
    await Promise.all(this.workers.map((w) => w.terminate()));
  }
}
