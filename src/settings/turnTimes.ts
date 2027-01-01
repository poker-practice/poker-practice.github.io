import type { TurnTimes } from "../bot/turn-time";

const seconds = (ms: number) => Math.max(1, Math.round(ms / 1000));

/** How long a live turn decision takes on this device, from a full table to
 *  just two players left in the match: "about 3 to 8 seconds". `times` is
 *  undefined while that's being timed, null if it couldn't be. */
export function describeTurnTimes(times: TurnTimes | null | undefined): string {
  if (!times) return "a few seconds";
  const [full, two] = [seconds(times.fullTable), seconds(times.headsUp)];
  if (two > full) return `about ${full} to ${two} seconds`;
  return `about ${full} ${full === 1 ? "second" : "seconds"}`;
}
