import { describe, expect, it } from "vitest";
import { describeTurnTimes } from "./turnTimes";

describe("describeTurnTimes", () => {
  it("gives the average of the two times in whole seconds", () => {
    expect(describeTurnTimes({ fullTable: 3100, headsUp: 7600 })).toBe("Takes about 5 seconds per decision on this device.");
    expect(describeTurnTimes({ fullTable: 1200, headsUp: 2700 })).toBe("Takes about 2 seconds per decision on this device.");
  });

  it("says at least a second", () => {
    expect(describeTurnTimes({ fullTable: 100, headsUp: 300 })).toBe("Takes about 1 second per decision on this device.");
  });

  it("gives no number while it's timing, or if that fails", () => {
    expect(describeTurnTimes(undefined)).toBe("Timing this device…");
    expect(describeTurnTimes(null)).toBe("Takes a few seconds per decision.");
  });
});
