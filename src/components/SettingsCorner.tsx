import { useOffline } from "../settings/useOffline";
import type { OfflineStatus } from "../bot/protocol";
import { GearIcon, OfflineIcon, ProgressRing } from "./icons";
import "./SettingsCorner.css";

const pct = (s: OfflineStatus) => (s.total ? Math.floor((100 * s.done) / s.total) : 0);

// Top-right by the table: the gear that opens Settings and, left of it,
// offline mode's indicator: the download's progress while it runs (paused,
// out of space), then a green filled circle once the data is saved. The
// indicator opens Settings too.
export default function SettingsCorner({ onOpen }: { onOpen: () => void }) {
  return (
    <div className="settings-corner">
      <OfflineIndicator onOpen={onOpen} />
      <button className="settings-gear" aria-label="Settings" title="Settings" onClick={onOpen}>
        <GearIcon />
      </button>
    </div>
  );
}

function OfflineIndicator({ onOpen }: { onOpen: () => void }) {
  const { status } = useOffline();
  if (!status) return null;
  const p = pct(status);
  switch (status.state) {
    case "complete":
      return (
        <button className="offline-indicator offline-on" aria-label="Offline mode: on" title="Offline mode is on" onClick={onOpen}>
          <OfflineIcon />
        </button>
      );
    case "downloading":
      return (
        <button className="offline-indicator offline-downloading" aria-label={`Offline mode: downloading, ${p}%`} onClick={onOpen}>
          <ProgressRing kind="downloading" fraction={p / 100} />
          <span>{p}%</span>
        </button>
      );
    case "paused":
      return (
        <button className="offline-indicator offline-paused" aria-label={`Offline mode: download paused, ${p}%`} onClick={onOpen}>
          <ProgressRing kind="paused" fraction={p / 100} />
          <span>{p}%</span>
        </button>
      );
    case "full":
      return (
        <button className="offline-indicator offline-full" aria-label="Offline mode: out of space" onClick={onOpen}>
          <ProgressRing kind="full" fraction={1} />
          <span>No space</span>
        </button>
      );
    default:
      return null;
  }
}
