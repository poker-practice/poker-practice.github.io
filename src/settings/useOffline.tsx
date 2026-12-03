// Offline mode as the page sees it: the download's status from the bot
// worker, the time it has left, and the ways to turn it on and off. Shared
// (a context) by the indicator by the gear and the Settings page's section.
// While it is on, the service worker keeps the app itself for offline use;
// while the download runs, the screen stays on.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { offlineStatus, onOffline, startDownload, stopOffline } from "../bot/client";
import type { OfflineStatus } from "../bot/protocol";
import { registerServiceWorker, unregisterServiceWorker } from "../serviceWorker";
import { addSample, secondsLeft, type Sample } from "./eta";

export interface Offline {
  /** Null until the worker answers. */
  status: OfflineStatus | null;
  /** Seconds the download has left (null: not known yet). */
  secondsLeft: number | null;
  /** Turning it on or off right now. */
  busy: "starting" | "stopping" | null;
  /** Why the last start or stop failed. */
  error: string | null;
  /** Turn it on, or resume the download (Resume, Try again). */
  start(): void;
  /** Turn it off: stop the download and delete the data. */
  stop(): void;
}

const OfflineContext = createContext<Offline | null>(null);

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

// Keep the screen on while the download runs (a phone stops a page it
// puts away).
function useWakeLock(on: boolean) {
  const lock = useRef<WakeLockSentinel | null>(null);
  useEffect(() => {
    if (!on || !("wakeLock" in navigator)) return;
    let cancelled = false;
    const take = () => {
      if (document.visibilityState !== "visible" || lock.current) return;
      navigator.wakeLock
        .request("screen")
        .then((l) => {
          if (cancelled) void l.release();
          else {
            lock.current = l;
            l.addEventListener("release", () => (lock.current = null));
          }
        })
        .catch(() => {});
    };
    take();
    document.addEventListener("visibilitychange", take);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", take);
      void lock.current?.release();
      lock.current = null;
    };
  }, [on]);
}

function useOfflineState(): Offline {
  const [status, setStatus] = useState<OfflineStatus | null>(null);
  const [busy, setBusy] = useState<Offline["busy"]>(null);
  const [error, setError] = useState<string | null>(null);
  const [left, setLeft] = useState<number | null>(null);
  const samples = useRef<Sample[]>([]);

  useEffect(() => {
    const stopListening = onOffline(setStatus);
    offlineStatus().then(setStatus, () => {});
    return stopListening;
  }, []);

  // The time left, from the progress reported while it downloads.
  useEffect(() => {
    if (status?.state !== "downloading") {
      samples.current = [];
      setLeft(null);
      return;
    }
    samples.current = addSample(samples.current, { t: performance.now(), done: status.done });
    setLeft(secondsLeft(samples.current, status.total));
  }, [status]);

  const state = status?.state;
  useEffect(() => {
    if (!state || state === "unsupported") return;
    if (state === "none") void unregisterServiceWorker();
    else registerServiceWorker();
  }, [state]);

  useWakeLock(state === "downloading");

  const start = useCallback(() => {
    setError(null);
    setBusy("starting");
    // Ask to keep the data (from the tap, where browsers want it asked).
    void navigator.storage?.persist?.().catch(() => false);
    startDownload()
      .then(setStatus, (e: unknown) => setError(messageOf(e)))
      .finally(() => setBusy(null));
  }, []);

  const stop = useCallback(() => {
    setError(null);
    setBusy("stopping");
    stopOffline()
      .then(setStatus, (e: unknown) => setError(messageOf(e)))
      .finally(() => setBusy(null));
  }, []);

  return useMemo(() => ({ status, secondsLeft: left, busy, error, start, stop }), [status, left, busy, error, start, stop]);
}

export function OfflineProvider({ children }: { children: ReactNode }) {
  const offline = useOfflineState();
  return <OfflineContext.Provider value={offline}>{children}</OfflineContext.Provider>;
}

export function useOffline(): Offline {
  const offline = useContext(OfflineContext);
  if (!offline) throw new Error("useOffline outside OfflineProvider");
  return offline;
}
