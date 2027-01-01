import type { TurnTimes } from "../bot/turn-time";

const seconds = (ms: number) => Math.max(1, Math.round(ms / 1000));

/** How long live turn decisions take on this device, in a sentence; `times`
 *  is undefined while that's being timed, null if it couldn't be. */
export function describeTurnTimes(times: TurnTimes | null | undefined): string {
  if (times === undefined) return "Each decision takes a few seconds (timing this device…).";
  if (times === null) return "Each decision takes a few seconds.";
  const [full, two] = [seconds(times.fullTable), seconds(times.headsUp)];
  const about = `On this device, each decision takes about ${full} ${full === 1 ? "second" : "seconds"}`;
  return two > full ? `${about} with a full table, and about ${two} when only the two of you are left in the match.` : `${about}.`;
}
