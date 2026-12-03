import { playHere } from "../tabLock";
import "./Dialog.css";
import "./OtherTab.css";

// Shown instead of the table while another tab is playing (src/tabLock.ts).
export default function OtherTab() {
  return (
    <div className="app-screen other-tab">
      <div className="dialog other-tab-card" role="alertdialog" aria-labelledby="other-tab-title">
        <h2 id="other-tab-title">Poker is open in another tab</h2>
        <p>Only one tab can play at a time. This one takes over by itself when the other closes.</p>
        <div className="dialog-buttons">
          <button className="dialog-button primary" autoFocus onClick={playHere}>
            Play here
          </button>
        </div>
      </div>
    </div>
  );
}
