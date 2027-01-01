import { describe, expect, it } from "vitest";
import { describeTurnTimes } from "./turnTimes";

describe("describeTurnTimes", () => {
  it("gives both times in whole seconds", () => {
    expect(describeTurnTimes({ fullTable: 3100, headsUp: 7600 })).toBe(
      "On this device, each decision takes about 3 seconds with a full table, and about 8 when only the two of you are left in the match.",
    );
    expect(describeTurnTimes({ fullTable: 1200, headsUp: 2700 })).toBe(
      "On this device, each decision takes about 1 second with a full table, and about 3 when only the two of you are left in the match.",
    );
  });

  it("gives one when they come to the same", () => {
    expect(describeTurnTimes({ fullTable: 300, headsUp: 900 })).toBe("On this device, each decision takes about 1 second.");
    expect(describeTurnTimes({ fullTable: 1900, headsUp: 1700 })).toBe("On this device, each decision takes about 2 seconds.");
  });

  it("says that it's timing, and does without if that fails", () => {
    expect(describeTurnTimes(undefined)).toBe("Each decision takes a few seconds (timing this device…).");
    expect(describeTurnTimes(null)).toBe("Each decision takes a few seconds.");
  });
});
