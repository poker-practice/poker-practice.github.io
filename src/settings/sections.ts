// The Settings page's sections, in order. A new one: a component (its rows,
// reading and changing settings with useSetting from store.ts) and an entry
// here.
import type { ComponentType } from "react";
import BotsSection from "./BotsSection";
import MatchSection from "./MatchSection";
import OfflineSection from "./OfflineSection";
import StreakSection from "./StreakSection";

export interface Section {
  id: string;
  title: string;
  Component: ComponentType;
}

export const SECTIONS: Section[] = [
  { id: "offline", title: "Offline", Component: OfflineSection },
  { id: "bots", title: "Bots", Component: BotsSection },
  { id: "match", title: "Match", Component: MatchSection },
  { id: "streak", title: "Streak", Component: StreakSection },
];
