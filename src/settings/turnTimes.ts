import type { TurnTimes } from "../bot/turn-time";

/** How long a live turn decision takes on this device, in a line: one number,
 *  the longer of a full table's and the last two players'. `times` is
 *  undefined while that's being timed, null if it couldn't be. */
export function describeTurnTimes(times: TurnTimes | null | undefined): string {
  if (times === undefined) return "Timing this device…";
  if (times === null) return "Takes a few seconds per decision.";
  const seconds = Math.max(1, Math.round(Math.max(times.fullTable, times.headsUp) / 1000));
  return `Takes about ${seconds} ${seconds === 1 ? "second" : "seconds"} per decision on this device.`;
}
