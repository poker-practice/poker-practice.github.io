// Small inline icons for the corner by the table and the Settings page.

// The gear: Feather's "settings" (MIT, https://feathericons.com).
export function GearIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  );
}

/** Offline mode on, the data saved: a filled circle with a down arrow (in
 *  the current color). */
export function OfflineIcon({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="11" fill="currentColor" />
      <path d="M12 6.6v9.6M7.8 12.1l4.2 4.2 4.2-4.2" stroke="#0b1220" strokeWidth="2.4" />
    </svg>
  );
}

const RING = 2 * Math.PI * 9.5;

/** The download's ring: how far along (0–1), with an arrow while it runs,
 *  pause bars when it stopped, "!" when the device is full. */
export function ProgressRing({ fraction, kind }: { fraction: number; kind: "downloading" | "paused" | "full" }) {
  const arc = kind === "full" ? RING : Math.max(0, Math.min(1, fraction)) * RING;
  const color = kind === "downloading" ? "#4fc3e6" : kind === "paused" ? "#7d8696" : "#c0503f";
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="9.5" stroke="#2a3242" strokeWidth="2.5" />
      {arc > 0 && (
        <circle cx="12" cy="12" r="9.5" stroke={color} strokeWidth="2.5" strokeDasharray={`${arc.toFixed(2)} ${RING.toFixed(2)}`} transform="rotate(-90 12 12)" />
      )}
      {kind === "downloading" && <path d="M12 8.2v6.6M9.4 12.4l2.6 2.6 2.6-2.6" stroke="#b8f4ff" strokeWidth="2" />}
      {kind === "paused" && <path d="M10 9.2v5.6M14 9.2v5.6" stroke="#aab2bf" strokeWidth="2" />}
      {kind === "full" && (
        <>
          <path d="M12 7.6v5.4" stroke="#ffd9d2" strokeWidth="2.2" />
          <circle cx="12" cy="16.4" r="1.2" fill="#ffd9d2" />
        </>
      )}
    </svg>
  );
}
