import { useGameState } from "./hooks/useGameState";
import GameTable from "./components/GameTable";
import SettingsPage, { useSettingsRoute } from "./settings/SettingsPage";
import { OfflineProvider } from "./settings/useOffline";
import { useSetting } from "./settings/store";

// The table and its Settings page: shown in the tab that's playing (App).
export default function Game() {
  const { gameState, dealHand, performAction, newGame, gameOver, isProcessingBots, retry, thinking, splitting, engineError } = useGameState();
  const [showCards, setShowCards] = useSetting("showCards");
  const settings = useSettingsRoute();

  return (
    <OfflineProvider>
      <GameTable
        gameState={gameState}
        onDeal={dealHand}
        onAction={performAction}
        gameOver={gameOver}
        onNewGame={newGame}
        isProcessingBots={isProcessingBots}
        faceUp={showCards}
        onToggleFaceUp={() => setShowCards(!showCards)}
        thinking={thinking}
        splitting={splitting}
        engineError={engineError}
        onRetry={retry}
        onOpenSettings={settings.show}
      />
      {settings.open && <SettingsPage onClose={settings.close} />}
    </OfflineProvider>
  );
}
