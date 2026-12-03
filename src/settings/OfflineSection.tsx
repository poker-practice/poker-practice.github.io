import { useCallback, useState } from "react";
import { DATA_BYTES } from "../bot/data-version";
import ConfirmDialog from "../components/ConfirmDialog";
import { describeLeft } from "./eta";
import { useOffline } from "./useOffline";

// "1.9 GB", kept on one line.
const gbNumber = (bytes: number) => (bytes / 1e9).toFixed(1);
const gb = (bytes: number) => `${gbNumber(bytes)}\u00a0GB`;
const pct = (done: number, total: number) => (total ? Math.floor((100 * done) / total) : 0);

// Offline mode: the bots' data saved on this device. On starts the
// download; off (after asking) stops it and deletes the data.
export default function OfflineSection() {
  const { status, secondsLeft, busy, error, start, stop } = useOffline();
  const [confirming, setConfirming] = useState(false);
  const cancel = useCallback(() => setConfirming(false), []);
  const state = status?.state;
  const total = status?.total || DATA_BYTES;
  const size = gb(total);
  const done = status?.done ?? 0;
  const on = state !== undefined && state !== "none" && state !== "unsupported";
  const progress = `${gbNumber(done)} of ${size} (${pct(done, total)}%)`;

  return (
    <>
      <div className="setting-row">
        <span id="offline-mode-label">Offline mode</span>
        <button
          className="switch"
          role="switch"
          aria-checked={on}
          aria-labelledby="offline-mode-label"
          disabled={!status || state === "unsupported" || busy !== null}
          onClick={() => (on ? setConfirming(true) : start())}
        />
      </div>

      {state === "unsupported" && <p className="setting-note">This browser can't save the bots' data (a private window can't).</p>}

      {(state === "none" || !status) && (
        <p className="setting-note">
          {busy === "starting"
            ? "Starting the download…"
            : `Saves the bots' data on this device (${size}), so the bots play without the internet and without waiting on the network. Use Wi-Fi: the download takes a few minutes, and you can keep playing meanwhile.`}
        </p>
      )}

      {state === "downloading" && (
        <>
          <p className="setting-note">
            Downloading: {progress}
            {secondsLeft !== null ? `, ${describeLeft(secondsLeft)}.` : "."}
          </p>
          <div className="progress-bar">
            <div style={{ width: `${pct(done, total)}%` }} />
          </div>
        </>
      )}

      {state === "paused" && status?.waiting && (
        <p className="setting-note">
          Saved: {progress}. Another tab still has the data open; this tab uses it once that tab lets go, and the bots play from the internet meanwhile.
        </p>
      )}

      {state === "paused" && !status?.waiting && (
        <>
          <p className="setting-note">
            Paused at {progress}. {status?.message ? `${status.message} ` : ""}It continues by itself when it can.
          </p>
          <div className="progress-bar paused">
            <div style={{ width: `${pct(done, total)}%` }} />
          </div>
          <div className="setting-actions">
            <button className="dialog-button" disabled={busy !== null} onClick={start}>
              Resume
            </button>
          </div>
        </>
      )}

      {state === "full" && (
        <>
          <p className="setting-note error">{status?.message}</p>
          <p className="setting-note">Saved so far: {progress}.</p>
          <div className="setting-actions">
            <button className="dialog-button" disabled={busy !== null} onClick={start}>
              Try again
            </button>
          </div>
        </>
      )}

      {(state === "downloading" || (state === "paused" && !status?.waiting)) && (
        <p className="setting-note">Keep this page open until it finishes. If you're on an iPhone, keep the app open and the screen on.</p>
      )}

      {state === "complete" && <p className="setting-note">Saved on this device ({size}). The bots play without the internet.</p>}

      {busy === "stopping" && <p className="setting-note">Deleting the bots' data…</p>}
      {error && <p className="setting-note error">{error}</p>}

      {confirming && (
        <ConfirmDialog
          title="Turn off offline mode?"
          confirm="Turn off"
          danger
          onCancel={cancel}
          onConfirm={() => {
            setConfirming(false);
            stop();
          }}
        >
          <p>This deletes the bots' data from this device ({size}). Downloading it again takes a few minutes.</p>
        </ConfirmDialog>
      )}
    </>
  );
}
