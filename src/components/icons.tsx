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

// The daily streak's flames (our own drawing): one per step (streak.ts,
// STEPS): outer and middle colors, plus the sparks' color from 365 days.
const FLAMES: [string, string, string?][] = [
  ["#e9b322", "#f8d35a"],
  ["#f08c1c", "#fbb549"],
  ["#ec6a24", "#f99a48"],
  ["#e2492e", "#f47e52"],
  ["#d12f3c", "#ef6162"],
  ["#bd1f5d", "#e55286"],
  ["#b41f93", "#de57bd"],
  ["#7f34c9", "#a96be6"],
  ["#0f9a8c", "#3cc6b2", "#f8d35a"],
  ["#17975a", "#4cc77f", "#f8d35a"],
  ["#4048c9", "#7b82ee", "#ff9ad5"],
  ["#6a2fd0", "#9d68f0", "#ffb35c"],
  ["#a3123f", "#f2a22c", "#f8d35a"],
  ["#5b2bb5", "#e3508f", "#ffd86b"],
  ["#0f8f9e", "#8b5be8", "#7ef0dc"],
  ["#d18a12", "#f6c945", "#fff3b8"],
];
const GREY: [string, string, string?] = ["#4f5765", "#6f7887"];
const PAUSED: [string, string, string?] = ["#2b86d1", "#5db3ee"];

/** A streak flame: lit at its step, grey (not played yet today) or paused
 *  (blue, with pause bars). Sparks and side flames from 365 days, a gold
 *  edge at 1,000. */
export function StreakFlameIcon({ step, state, size }: { step: number; state: "lit" | "grey" | "paused"; size: number }) {
  const [outer, middle, spark] = state === "lit" ? FLAMES[Math.max(0, Math.min(15, step))] : state === "grey" ? GREY : PAUSED;
  const grand = state === "lit" && spark !== undefined;
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true">
      {grand && (
        <>
          <path d="M15 37C9 33 8 25 11 18C13 26 16 29 20 30Z" fill={outer} />
          <path d="M49 35C55 31 56 23 53 16C51 24 48 27 44 28Z" fill={outer} />
          <circle cx="9" cy="12" r="1.7" fill={spark} />
          <circle cx="56" cy="9" r="1.4" fill={spark} />
          <circle cx="6" cy="27" r="1.1" fill={spark} />
          <circle cx="59" cy="24" r="1.2" fill={spark} />
        </>
      )}
      <path
        d="M32 3C35 12 48 19 49 36C50 50 42 61 32 61C22 61 14 51 15 37C16 28 21 22 25 17C25 23 27 27 30 28C28 19 29 10 32 3Z"
        fill={outer}
        {...(state === "lit" && step >= 15 ? { stroke: "#f6c945", strokeWidth: 2.4, strokeLinejoin: "round" as const } : {})}
      />
      <path d="M33 20C36 27 43 32 43 43C43 52 38 57 32 57C26 57 21 52 21 44C21 38 24 34 27 31C27 36 29 39 31 40C30 34 31 26 33 20Z" fill={middle} />
      {state === "paused" ? (
        <>
          <rect x="26.5" y="40" width="4" height="12" rx="1.2" fill="#fff" />
          <rect x="33.5" y="40" width="4" height="12" rx="1.2" fill="#fff" />
        </>
      ) : (
        <path
          d="M32 40C35.5 43.5 39 46 39 49.5C39 52.4 36.4 53.6 34.3 52.4C34.7 54.2 35.6 55.5 37 56.2H27C28.4 55.5 29.3 54.2 29.7 52.4C27.6 53.6 25 52.4 25 49.5C25 46 28.5 43.5 32 40Z"
          fill="#fff"
          opacity={state === "grey" ? 0.85 : 1}
        />
      )}
    </svg>
  );
}
