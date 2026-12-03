// One tab at a time plays: the one holding the Web Lock TAB_LOCK. The newest
// tab plays: opening or reloading the app takes the lock (`steal`), and the
// tab that had it shows "Poker is open in another tab"
// (components/OtherTab.tsx), queued for the lock, so it takes over by itself
// when the playing tab closes (if it's out of sight, after a moment: the
// playing tab may only be reloading); its Play here takes the lock back. Two
// tabs would otherwise overwrite each other's saved match, and a browser lets
// one tab at a time open the saved data's files.
//
// Why the newest tab and not the first: Chrome on iOS loads the app in a
// hidden page while you type its address (Preload webpages), and that copy
// can end up holding the lock where nobody can see or close it. Taking the
// lock at start means the tab you opened plays, whatever had it.
//
// A module-level singleton (React's StrictMode can't request twice), started
// by claimTab() in main.tsx before the first render.
import { useSyncExternalStore } from "react";

export type TabState = "starting" | "active" | "waiting";

const TAB_LOCK = "poker-practice-table";

/** How long a waiting tab that's out of sight leaves the lock free once the
 *  playing tab lets go: that tab may be reloading. */
const RELOAD_GRACE_MS = 3000;

let state: TabState = "starting";
const listeners = new Set<() => void>();
/** Our request waiting in the queue (called off by Play here). */
let queued: AbortController | null = null;
/** A try later (RELOAD_GRACE_MS), called off by Play here. */
let cancelLater: (() => void) | null = null;
let claimed = false;

function setState(next: TabState) {
  if (state === next) return;
  state = next;
  for (const l of listeners) l();
}

// Ask for the lock; once granted, hold it until the tab closes or another
// tab takes it.
function request(options: LockOptions, inLine = false): void {
  let held = false;
  navigator.locks
    .request(TAB_LOCK, options, (lock) => {
      if (!lock) {
        // Asked only if free, and another tab has it: wait in line.
        setState("waiting");
        queue();
        return;
      }
      if (inLine && document.visibilityState === "hidden") {
        // The playing tab let go while this one is out of sight: it may be
        // reloading, so leave it the lock for a moment.
        later();
        return;
      }
      held = true;
      setState("active");
      return new Promise<void>(() => {});
    })
    .catch(() => {
      // A held lock ends this way only when another tab takes it: wait for
      // it again. (A request we called off ourselves was never held.)
      if (!held) return;
      setState("waiting");
      queue();
    });
}

function queue() {
  queued = new AbortController();
  request({ signal: queued.signal }, true);
}

// Ask again (if it's free) after RELOAD_GRACE_MS, or as soon as this tab is
// looked at.
function later() {
  const retry = () => {
    cancel();
    request({ ifAvailable: true });
  };
  const onVisible = () => {
    if (document.visibilityState === "visible") retry();
  };
  const timer = setTimeout(retry, RELOAD_GRACE_MS);
  document.addEventListener("visibilitychange", onVisible);
  const cancel = () => {
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", onVisible);
    cancelLater = null;
  };
  cancelLater = cancel;
}

/** Start: play here, taking the lock from any tab that has it. */
export function claimTab(): void {
  if (claimed) return;
  claimed = true;
  // Without Web Locks (plain http away from localhost, where the data can't
  // be saved either), every tab plays.
  if (typeof navigator === "undefined" || !navigator.locks) {
    setState("active");
    return;
  }
  request({ steal: true });
}

/** Play here: take the lock from the tab that has it. */
export function playHere(): void {
  if (state !== "waiting") return;
  queued?.abort();
  queued = null;
  cancelLater?.();
  request({ steal: true });
}

/** This tab is the one playing (it may save the match). */
export function isActiveTab(): boolean {
  return state === "active";
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useTabState(): TabState {
  return useSyncExternalStore(subscribe, () => state);
}

// In development, an edit to this file reloads the page: a fresh copy of it
// would otherwise wait behind the lock its old copy still holds.
if (import.meta.hot) import.meta.hot.accept(() => location.reload());
