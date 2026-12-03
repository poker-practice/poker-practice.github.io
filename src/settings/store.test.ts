import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULTS, parse } from "./store";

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
    expect(JSON.parse(saved.get("settings")!)).toEqual({ showCards: false });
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

  it("sends the bots no settings yet", async () => {
    const store = await import("./store");
    expect(store.botSettings()).toEqual({});
  });
});
