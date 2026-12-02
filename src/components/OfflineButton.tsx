import { useEffect, useRef, useState } from "react";
import { offlineStatus, onOffline, startDownload } from "../bot/client";
import type { OfflineStatus } from "../bot/protocol";
import { DATA_BYTES } from "../bot/data-version";
import { registerServiceWorker } from "../serviceWorker";
import "./OfflineButton.css";

// Only the installed iPhone app (Home Screen) offers offline play: its
// storage is its own and lasts. `?standalone=1` shows it in a browser tab,
// for testing.
const standalone =
  (navigator as Navigator & { standalone?: boolean }).standalone === true ||
  new URLSearchParams(location.search).get("standalone") === "1";

const gb = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;
const pct = (s: OfflineStatus) => (s.total ? Math.floor((100 * s.done) / s.total) : 0);

// Keep the screen on while the download runs (iOS stops a backgrounded app).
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

// "Enable Offline", top-right: shown in the installed app until the bots'
// data is saved on the phone. Tapping it explains the download; while it
// runs, the button shows how far along it is.
export default function OfflineButton() {
  const [status, setStatus] = useState<OfflineStatus | null>(null);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!standalone) return;
    const stop = onOffline(setStatus);
    offlineStatus().then(setStatus, () => {});
    return stop;
  }, []);

  const state = status?.state;
  // Once offline play is on, the app itself is kept for offline use too.
  useEffect(() => {
    if (state && state !== "none" && state !== "unsupported") registerServiceWorker();
  }, [state]);
  useWakeLock(state === "downloading");

  if (!standalone || !status || state === "unsupported" || state === "complete") return null;

  const begin = () => {
    setError(null);
    // Ask iOS to keep the files (needs the tap, on the page).
    void navigator.storage?.persist?.().catch(() => false);
    startDownload().then(setStatus, (e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  };

  let label = "Enable Offline";
  if (state === "downloading") label = `Offline ${pct(status)}%`;
  else if (state === "paused") label = `Offline ${pct(status)}% · paused`;
  else if (state === "full") label = "Offline: no space";

  return (
    <>
      <button className={`offline-toggle offline-${state}`} onClick={() => setOpen(true)}>
        {label}
      </button>
      {open && (
        <div className="offline-backdrop" onClick={() => setOpen(false)}>
          <div className="offline-dialog" role="dialog" aria-label="Offline play" onClick={(e) => e.stopPropagation()}>
            {state === "none" ? (
              <>
                <h2>Play offline</h2>
                <p>
                  Download the bots' data to this iPhone ({gb(DATA_BYTES)}) so you can play without an internet
                  connection.
                </p>
                <p>
                  Use Wi-Fi, and keep the app open until it finishes: about 5–15 minutes. You can keep playing
                  meanwhile.
                </p>
              </>
            ) : (
              <>
                <h2>{state === "full" ? "Out of space" : "Saving for offline play"}</h2>
                <p>
                  {gb(status.done)} of {gb(status.total)} saved ({pct(status)}%).
                </p>
                {state === "downloading" && <p>Keep the app open until it finishes. You can keep playing meanwhile.</p>}
                {state === "paused" && (
                  <p>
                    The download stopped{status.message ? ` (${status.message})` : ""}. It goes on by itself once
                    the connection is back, or tap Resume.
                  </p>
                )}
                {state === "full" && <p>{status.message}</p>}
              </>
            )}
            {error && <p className="offline-error">{error}</p>}
            <div className="offline-buttons">
              <button onClick={() => setOpen(false)}>{state === "none" ? "Cancel" : "Close"}</button>
              {state === "none" && (
                <button
                  className="primary"
                  onClick={() => {
                    begin();
                    setOpen(false);
                  }}
                >
                  Download
                </button>
              )}
              {(state === "paused" || state === "full") && (
                <button className="primary" onClick={begin}>
                  {state === "full" ? "Try again" : "Resume"}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
