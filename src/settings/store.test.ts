import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULTS, parse, toThinkSeconds } from "./store";

describe("parse", () => {
  it("gives the defaults with nothing saved", () => {
    expect(parse(null)).toEqual(DEFAULTS);
  });

  it("reads Show cards from where it was kept before, with no settings yet", () => {
    expect(parse(null, "1")).toEqual({ ...DEFAULTS, showCards: true });
    expect(parse(null, "0")).toEqual({ ...DEFAULTS, showCards: false });
  });

  it("prefers the settings to the old key", () => {
    expect(parse(JSON.stringify({ showCards: false }), "1").showCards).toBe(false);
  });

  it("keeps the defaults for a damaged record, wrong types and unknown keys", () => {
    expect(parse("{not json")).toEqual(DEFAULTS);
    expect(parse("null")).toEqual(DEFAULTS);
    expect(parse(JSON.stringify({ showCards: "yes", other: 1 }))).toEqual(DEFAULTS);
  });

  it("has no minimum thinking time unless one is saved", () => {
    expect(DEFAULTS.minThinkSeconds).toBe(0);
    expect(parse(JSON.stringify({ showCards: true }))).toEqual({ ...DEFAULTS, showCards: true, minThinkSeconds: 0 });
    expect(parse(JSON.stringify({ minThinkSeconds: 2.5 })).minThinkSeconds).toBe(2.5);
  });

  it("keeps a saved minimum thinking time within its limits", () => {
    expect(parse('{"minThinkSeconds":-4}').minThinkSeconds).toBe(0);
    expect(parse('{"minThinkSeconds":5000}').minThinkSeconds).toBe(999);
    expect(parse('{"minThinkSeconds":1e999}').minThinkSeconds).toBe(0);
    expect(parse('{"minThinkSeconds":"3"}').minThinkSeconds).toBe(0);
  });
});

describe("autoRebuy", () => {
  it("is off (a freezeout) unless turned on", () => {
    expect(DEFAULTS.autoRebuy).toBe(false);
    expect(parse(JSON.stringify({ showCards: true, minThinkSeconds: 2 })).autoRebuy).toBe(false);
    expect(parse(JSON.stringify({ autoRebuy: true })).autoRebuy).toBe(true);
    expect(parse(JSON.stringify({ autoRebuy: 1 })).autoRebuy).toBe(false);
  });

  it("is still on if it was turned on under its first name", () => {
    expect(parse(JSON.stringify({ ...DEFAULTS, autoRebuy: undefined, refillBusted: true }))).toEqual({ ...DEFAULTS, autoRebuy: true });
    expect(parse(JSON.stringify({ refillBusted: false })).autoRebuy).toBe(false);
    expect(parse(JSON.stringify({ refillBusted: 1 })).autoRebuy).toBe(false);
    // Changed since: the new name counts.
    expect(parse(JSON.stringify({ autoRebuy: false, refillBusted: true })).autoRebuy).toBe(false);
  });
});

describe("liveTurn", () => {
  it("is off unless turned on", () => {
    expect(DEFAULTS.liveTurn).toBe(false);
    expect(parse(JSON.stringify({ showCards: true, minThinkSeconds: 2 })).liveTurn).toBe(false);
    expect(parse(JSON.stringify({ liveTurn: true })).liveTurn).toBe(true);
    expect(parse(JSON.stringify({ liveTurn: "on" })).liveTurn).toBe(false);
  });
});

describe("showStreak", () => {
  it("is on unless turned off", () => {
    expect(DEFAULTS.showStreak).toBe(true);
    expect(parse(JSON.stringify({ showStreak: false })).showStreak).toBe(false);
    expect(parse(JSON.stringify({ showStreak: "no" })).showStreak).toBe(true);
  });
});

describe("toThinkSeconds", () => {
  it("reads typed text", () => {
    const cases: [string, number | null][] = [
      ["3", 3], [" 3 ", 3], ["0.5", 0.5], ["0,5", 0.5], ["5.", 5], ["1000", 999], ["-1", 0],
      ["", null], [" ", null], [".", null], ["abc", null], ["1,2,3", null],
    ];
    for (const [text, want] of cases) expect(toThinkSeconds(text), JSON.stringify(text)).toBe(want);
  });

  it("rounds to a hundredth", () => {
    expect(toThinkSeconds(2.3 - 1)).toBe(1.3);
    expect(toThinkSeconds(0.126)).toBe(0.13);
  });
});

// The store itself, against an in-memory localStorage (a fresh module each
// test: it keeps the settings it read).
describe("settings store", () => {
  let saved: Map<string, string>;
  beforeEach(() => {
    saved = new Map();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => saved.get(k) ?? null,
      setItem: (k: string, v: string) => void saved.set(k, v),
    });
    vi.resetModules();
  });
  afterEach(() => vi.unstubAllGlobals());

  it("loads, changes, saves and tells subscribers", async () => {
    saved.set("6max-debug", "1");
    const store = await import("./store");
    expect(store.getSettings().showCards).toBe(true);
    const heard = vi.fn();
    const stop = store.subscribe(heard);
    store.setSetting("showCards", false);
    expect(store.getSettings().showCards).toBe(false);
    expect(JSON.parse(saved.get("settings")!)).toEqual({ ...DEFAULTS, showCards: false });
    expect(heard).toHaveBeenCalledTimes(1);
    stop();
    store.setSetting("showCards", true);
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it("still works when storage refuses to save", async () => {
    vi.stubGlobal("localStorage", {
      getItem: () => null,
      setItem: () => {
        throw new Error("full");
      },
    });
    const store = await import("./store");
    store.setSetting("showCards", true);
    expect(store.getSettings().showCards).toBe(true);
  });

  it("sends the bots the settings they play by", async () => {
    const store = await import("./store");
    expect(store.botSettings()).toEqual({ liveTurn: false });
    store.setSetting("liveTurn", true);
    store.setSetting("minThinkSeconds", 3);
    expect(store.botSettings()).toEqual({ liveTurn: true });
  });
});
