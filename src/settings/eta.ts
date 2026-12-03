// The time a download has left, from its speed over the last WINDOW_MS (the
// progress it reported, a sample per saved chunk).

export interface Sample {
  /** When (ms). */
  t: number;
  /** Bytes saved by then. */
  done: number;
}

export const WINDOW_MS = 20000;
/** No estimate until the samples span this long. */
export const MIN_SPAN_MS = 5000;

/** The samples with `s` added: those of the last WINDOW_MS, and the one
 *  just before them (so the window is covered). Fewer bytes than before (a
 *  new download) starts over. */
export function addSample(samples: readonly Sample[], s: Sample): Sample[] {
  const last = samples[samples.length - 1];
  if (last && s.done < last.done) return [s];
  const out = [...samples, s];
  while (out.length > 2 && s.t - out[1].t >= WINDOW_MS) out.shift();
  return out;
}

/** Seconds left to save `total` bytes at the samples' speed, or null until
 *  they span MIN_SPAN_MS (or show no progress). */
export function secondsLeft(samples: readonly Sample[], total: number): number | null {
  if (samples.length < 2) return null;
  const a = samples[0];
  const b = samples[samples.length - 1];
  const span = b.t - a.t;
  if (span < MIN_SPAN_MS || b.done <= a.done) return null;
  const perMs = (b.done - a.done) / span;
  return Math.max(0, total - b.done) / perMs / 1000;
}

/** "about 3 minutes left", "less than a minute left". */
export function describeLeft(seconds: number): string {
  if (seconds < 60) return "less than a minute left";
  const minutes = Math.round(seconds / 60);
  return minutes === 1 ? "about 1 minute left" : `about ${minutes} minutes left`;
}
