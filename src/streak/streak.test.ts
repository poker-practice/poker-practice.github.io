import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dayKey, daysBetween, finishesHand, flameStep, recordHand, STEPS, streakView, toRecord } from "./streak";
import type { StreakRecord } from "./streak";
import { advanceStreet, applyAction, createTable, startHand } from "../engine/game";
import type { EngineState } from "../engine/game";

const rec = (count: number, last: string, longest = count): StreakRecord => ({ count, last, longest });

describe("dayKey and daysBetween", () => {
  it("names the local day", () => {
    expect(dayKey(new Date(2026, 0, 5, 0, 0, 1))).toBe("2026-01-05");
    expect(dayKey(new Date(2026, 11, 31, 23, 59, 59))).toBe("2026-12-31");
  });

  it("counts calendar days across month and year ends and leap days", () => {
    expect(daysBetween("2026-01-31", "2026-02-01")).toBe(1);
    expect(daysBetween("2026-12-31", "2027-01-01")).toBe(1);
    expect(daysBetween("2028-02-28", "2028-03-01")).toBe(2);
    expect(daysBetween("2027-02-28", "2027-03-01")).toBe(1);
    expect(daysBetween("2026-12-21", "2026-12-18")).toBe(-3);
  });

  it("isn't thrown by daylight saving changes", () => {
    // US and EU changes: a 23- and a 25-hour day are still one day each.
    expect(daysBetween("2026-03-07", "2026-03-09")).toBe(2);
    expect(daysBetween("2026-10-24", "2026-10-26")).toBe(2);
    expect(daysBetween("2026-10-31", "2026-11-02")).toBe(2);
  });
});

describe("toRecord", () => {
  it("accepts a record", () => {
    expect(toRecord({ count: 3, last: "2026-12-21", longest: 12 })).toEqual(rec(3, "2026-12-21", 12));
  });

  it("takes the count as the longest when none is saved (an older record) or it can't be right", () => {
    expect(toRecord({ count: 3, last: "2026-12-21" })).toEqual(rec(3, "2026-12-21", 3));
    for (const longest of [null, "12", 12.5, 2, -1])
      expect(toRecord({ count: 3, last: "2026-12-21", longest }), JSON.stringify(longest)).toEqual(rec(3, "2026-12-21", 3));
  });

  it("refuses anything else", () => {
    for (const bad of [null, 5, "x", {}, { count: 0, last: "2026-12-21" }, { count: 1.5, last: "2026-12-21" },
      { count: 2, last: "2026-13-01" }, { count: 2, last: "2026-02-30" }, { count: 2, last: "21/12/2026" }, { count: "2", last: "2026-12-21" }])
      expect(toRecord(bad), JSON.stringify(bad)).toBeNull();
  });
});

describe("streakView", () => {
  const r = rec(8, "2026-12-21");
  it("shows nothing with no streak", () => {
    expect(streakView(null, "2026-12-21")).toEqual({ state: "none", count: 0, missed: 0 });
  });
  it("is lit the day played", () => {
    expect(streakView(r, "2026-12-21")).toEqual({ state: "lit", count: 8, missed: 0 });
  });
  it("is grey the next day, until a hand", () => {
    expect(streakView(r, "2026-12-22")).toEqual({ state: "grey", count: 8, missed: 0 });
  });
  it("is paused after one or two missed days", () => {
    expect(streakView(r, "2026-12-23")).toEqual({ state: "paused", count: 8, missed: 1 });
    expect(streakView(r, "2026-12-24")).toEqual({ state: "paused", count: 8, missed: 2 });
  });
  it("is gone once the third missed day ends", () => {
    expect(streakView(r, "2026-12-25")).toEqual({ state: "none", count: 0, missed: 0 });
    expect(streakView(r, "2027-06-01")).toEqual({ state: "none", count: 0, missed: 0 });
  });
  it("counts a last day after today (the clock set back) as today", () => {
    expect(streakView(r, "2026-12-19")).toEqual({ state: "lit", count: 8, missed: 0 });
  });
});

describe("recordHand", () => {
  it("starts a streak at 1", () => {
    expect(recordHand(null, "2026-12-21")).toEqual({ record: rec(1, "2026-12-21"), firstToday: true });
  });
  it("counts a day once", () => {
    const r = rec(4, "2026-12-21");
    const out = recordHand(r, "2026-12-21");
    expect(out.firstToday).toBe(false);
    expect(out.record).toBe(r);
  });
  it("adds the next day", () => {
    expect(recordHand(rec(4, "2026-12-21"), "2026-12-22")).toEqual({ record: rec(5, "2026-12-22"), firstToday: true });
  });
  it("forgives one and two missed days; the number counts days played", () => {
    expect(recordHand(rec(4, "2026-12-21"), "2026-12-23").record).toEqual(rec(5, "2026-12-23"));
    expect(recordHand(rec(4, "2026-12-21"), "2026-12-24").record).toEqual(rec(5, "2026-12-24"));
  });
  it("starts again at 1 after three missed days", () => {
    expect(recordHand(rec(4, "2026-12-21"), "2026-12-25")).toEqual({ record: rec(1, "2026-12-25", 4), firstToday: true });
  });
  it("keeps the longest streak until a longer one passes it", () => {
    expect(recordHand(rec(1, "2026-12-21", 4), "2026-12-22").record).toEqual(rec(2, "2026-12-22", 4));
    expect(recordHand(rec(3, "2026-12-21", 4), "2026-12-22").record).toEqual(rec(4, "2026-12-22", 4));
    expect(recordHand(rec(4, "2026-12-21", 4), "2026-12-22").record).toEqual(rec(5, "2026-12-22", 5));
    // A shorter streak that ends doesn't change it.
    expect(recordHand(rec(3, "2026-12-21", 9), "2026-12-31").record).toEqual(rec(1, "2026-12-31", 9));
  });
  it("goes over month and year ends", () => {
    expect(recordHand(rec(9, "2026-12-31"), "2027-01-01").record).toEqual(rec(10, "2027-01-01"));
    expect(recordHand(rec(9, "2026-11-30"), "2026-12-03").record).toEqual(rec(10, "2026-12-03"));
  });
  it("keeps the streak when the clock is set back, and moves the day back", () => {
    expect(recordHand(rec(6, "2026-12-21", 9), "2026-12-20")).toEqual({ record: rec(6, "2026-12-20", 9), firstToday: false });
  });
});

describe("flameStep", () => {
  it("changes at each step's day", () => {
    expect(flameStep(1)).toBe(0);
    expect(flameStep(6)).toBe(0);
    STEPS.forEach((days, i) => {
      expect(flameStep(days)).toBe(i);
      if (days > 1) expect(flameStep(days - 1)).toBe(i - 1);
    });
    expect(flameStep(5000)).toBe(15);
  });
});

describe("finishesHand", () => {
  // Plays a hand with the real engine, everyone folding to the big blind.
  function playHand(start: EngineState): EngineState[] {
    const seen = [start];
    let s = start;
    while (s.phase === "betting" || s.phase === "street-complete") {
      s = s.phase === "betting" ? applyAction(s, { type: "fold" }) : advanceStreet(s);
      seen.push(s);
    }
    return seen;
  }

  it("is a hand in play ending, and nothing else", () => {
    const states = [createTable()];
    states.push(startHand(states[0]));
    states.push(...playHand(states[1]).slice(1));
    const finished = states.slice(1).filter((s, i) => finishesHand(states[i].phase, s.phase));
    expect(finished).toHaveLength(1);
    expect(finished[0].phase).toBe("hand-over");
  });

  it("counts a hand that ends the match", () => {
    expect(finishesHand("betting", "match-over")).toBe(true);
    expect(finishesHand("street-complete", "hand-over")).toBe(true);
  });

  it("doesn't count loading, New Game, a reload mid-hand or a match over before a deal", () => {
    expect(finishesHand("hand-over", "waiting")).toBe(false); // New Game
    expect(finishesHand("betting", "waiting")).toBe(false); // New Game mid-hand
    expect(finishesHand("waiting", "betting")).toBe(false); // a deal
    expect(finishesHand("waiting", "match-over")).toBe(false);
    expect(finishesHand("hand-over", "hand-over")).toBe(false);
  });
});

// The store, against an in-memory localStorage (a fresh module each test).
describe("streak store", () => {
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

  it("counts the day's first hand and saves it, with no flame or message on days 1 and 2", async () => {
    const store = await import("./store");
    expect(store.getRecord()).toBeNull();
    store.countFinishedHand(new Date(2026, 11, 20, 9));
    expect(JSON.parse(saved.get("streak")!)).toEqual(rec(1, "2026-12-20"));
    expect(store.getCelebration()).toBeNull();
    store.countFinishedHand(new Date(2026, 11, 21, 9));
    expect(store.getRecord()).toEqual(rec(2, "2026-12-21"));
    expect(store.getCelebration()).toBeNull();
  });

  it("brings the flame and message from day 3, once a day", async () => {
    saved.set("streak", JSON.stringify(rec(2, "2026-12-20")));
    const store = await import("./store");
    const heard = vi.fn();
    store.subscribe(heard);
    store.countFinishedHand(new Date(2026, 11, 21, 9));
    expect(store.getRecord()).toEqual(rec(3, "2026-12-21"));
    expect(store.getCelebration()).toEqual({ count: 3, message: true });
    store.dismissMessage();
    expect(store.getCelebration()).toEqual({ count: 3, message: false });
    store.endCelebration();
    expect(store.getCelebration()).toBeNull();
    store.countFinishedHand(new Date(2026, 11, 21, 23, 59));
    expect(store.getCelebration()).toBeNull();
    store.countFinishedHand(new Date(2026, 11, 22, 0, 1));
    expect(store.getRecord()).toEqual(rec(4, "2026-12-22"));
    expect(store.getCelebration()).toEqual({ count: 4, message: true });
    expect(heard).toHaveBeenCalledTimes(4);
  });

  it("shows nothing when a broken streak starts again at 1", async () => {
    saved.set("streak", JSON.stringify(rec(40, "2026-12-10")));
    const store = await import("./store");
    store.countFinishedHand(new Date(2026, 11, 21, 9));
    expect(store.getRecord()).toEqual(rec(1, "2026-12-21", 40));
    expect(store.getCelebration()).toBeNull();
  });

  it("saves the longest streak, from a record that didn't have it, for later visits", async () => {
    saved.set("streak", JSON.stringify({ count: 40, last: "2026-12-10" }));
    let store = await import("./store");
    expect(store.getRecord()).toEqual(rec(40, "2026-12-10", 40));
    store.countFinishedHand(new Date(2026, 11, 21, 9));
    expect(JSON.parse(saved.get("streak")!)).toEqual(rec(1, "2026-12-21", 40));
    vi.resetModules();
    store = await import("./store");
    store.countFinishedHand(new Date(2026, 11, 22, 9));
    expect(JSON.parse(saved.get("streak")!)).toEqual(rec(2, "2026-12-22", 40));
  });

  it("reads a saved streak and ignores a damaged one", async () => {
    saved.set("streak", JSON.stringify(rec(40, "2026-12-20")));
    let store = await import("./store");
    expect(store.getRecord()).toEqual(rec(40, "2026-12-20"));
    vi.resetModules();
    saved.set("streak", "{oops");
    store = await import("./store");
    expect(store.getRecord()).toBeNull();
  });

  it("picks up a day another tab counted", async () => {
    const store = await import("./store");
    expect(store.getRecord()).toBeNull();
    saved.set("streak", JSON.stringify(rec(5, "2026-12-21")));
    store.countFinishedHand(new Date(2026, 11, 21, 12));
    expect(store.getRecord()).toEqual(rec(5, "2026-12-21"));
    expect(store.getCelebration()).toBeNull();
  });
});
