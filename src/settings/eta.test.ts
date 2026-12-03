import { describe, expect, it } from "vitest";
import { addSample, describeLeft, secondsLeft, WINDOW_MS, type Sample } from "./eta";

const MB = 1e6;

describe("time left", () => {
  it("waits until the samples span 5 seconds", () => {
    let s: Sample[] = [];
    s = addSample(s, { t: 0, done: 0 });
    s = addSample(s, { t: 4000, done: 40 * MB });
    expect(secondsLeft(s, 1000 * MB)).toBeNull();
    s = addSample(s, { t: 5000, done: 50 * MB });
    // 10 MB/s, 950 MB to go.
    expect(secondsLeft(s, 1000 * MB)).toBeCloseTo(95);
  });

  it("uses the speed of the last 20 seconds", () => {
    let s: Sample[] = [];
    // 1 MB/s for a minute, then 10 MB/s for 30 s.
    for (let t = 0; t <= 60000; t += 1000) s = addSample(s, { t, done: (t / 1000) * MB });
    for (let t = 61000; t <= 90000; t += 1000) s = addSample(s, { t, done: 60 * MB + ((t - 60000) / 1000) * 10 * MB });
    expect(s[s.length - 1].t - s[0].t).toBeLessThanOrEqual(WINDOW_MS + 1000);
    const last = s[s.length - 1].done;
    expect(secondsLeft(s, last + 100 * MB)).toBeCloseTo(10);
  });

  it("starts over when a new download reports fewer bytes", () => {
    const s = addSample([{ t: 0, done: 0 }, { t: 9000, done: 90 * MB }], { t: 10000, done: 1 * MB });
    expect(s).toEqual([{ t: 10000, done: 1 * MB }]);
  });

  it("gives nothing without progress", () => {
    expect(secondsLeft([{ t: 0, done: 5 }, { t: 9000, done: 5 }], 100)).toBeNull();
  });

  it("reads in minutes", () => {
    expect(describeLeft(20)).toBe("less than a minute left");
    expect(describeLeft(80)).toBe("about 1 minute left");
    expect(describeLeft(150)).toBe("about 3 minutes left");
  });
});
