import { useEffect } from "react";
import { useTabState } from "./tabLock";
import { shutdown } from "./bot/client";
import Game from "./Game";
import OtherTab from "./components/OtherTab";

// One tab at a time plays (src/tabLock.ts): this one shows the game, or
// "open in another tab" while another plays.
export default function App() {
  const tab = useTabState();

  // Another tab took over: stop this tab's bots, which lets go of the
  // saved data's files for that tab.
  useEffect(() => {
    if (tab === "waiting") void shutdown();
  }, [tab]);

  if (tab === "waiting") return <OtherTab />;
  if (tab === "starting") return <div className="app-screen" />;
  return <Game />;
}
