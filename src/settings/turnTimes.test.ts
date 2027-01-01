import { describe, expect, it } from "vitest";
import { describeTurnTimes } from "./turnTimes";

describe("describeTurnTimes", () => {
  it("gives both times in whole seconds", () => {
    expect(describeTurnTimes({ fullTable: 3100, headsUp: 7600 })).toBe("about 3 to 8 seconds");
    expect(describeTurnTimes({ fullTable: 1200, headsUp: 2700 })).toBe("about 1 to 3 seconds");
  });

  it("gives one when they come to the same", () => {
    expect(describeTurnTimes({ fullTable: 300, headsUp: 900 })).toBe("about 1 second");
    expect(describeTurnTimes({ fullTable: 1900, headsUp: 1700 })).toBe("about 2 seconds");
  });

  it("gives no number while it's timing, or if that fails", () => {
    expect(describeTurnTimes(undefined)).toBe("a few seconds");
    expect(describeTurnTimes(null)).toBe("a few seconds");
  });
});
