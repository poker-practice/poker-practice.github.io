import { useCallback, useEffect, useRef, useState } from "react";
import { SECTIONS } from "./sections";
import "../components/Dialog.css";
import "./SettingsPage.css";

// The Settings page, over the table (which keeps playing underneath): a
// column of sections (sections.ts). Done, Esc and the browser's Back close
// it; it is a history entry (#settings) so that Back does.
export default function SettingsPage({ onClose }: { onClose: () => void }) {
  const done = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    // Focus goes back where it was (the gear) when the page closes.
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    done.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      before?.focus();
    };
  }, [onClose]);
  return (
    <div className="app-screen settings-page" role="dialog" aria-modal="true" aria-labelledby="settings-title">
      <div className="settings-column">
        <header className="settings-header">
          <h1 id="settings-title">Settings</h1>
          <button ref={done} className="dialog-button primary" onClick={onClose}>
            Done
          </button>
        </header>
        {SECTIONS.map(({ id, title, Component }) => (
          <section key={id} className="settings-section" aria-labelledby={`settings-${id}`}>
            <h2 id={`settings-${id}`}>{title}</h2>
            <Component />
          </section>
        ))}
      </div>
    </div>
  );
}

/** Whether Settings is open, as a history entry: show() adds #settings,
 *  close() goes back from it, and the browser's Back closes it. */
export function useSettingsRoute(): { open: boolean; show: () => void; close: () => void } {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    // A page loaded at #settings (reloaded with Settings open) starts at the
    // table.
    if (location.hash === "#settings") history.replaceState(null, "", location.pathname + location.search);
    const onPop = () => setOpen(history.state?.settings === true);
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  const show = useCallback(() => {
    if (history.state?.settings !== true) history.pushState({ settings: true }, "", "#settings");
    setOpen(true);
  }, []);
  const close = useCallback(() => {
    // Back from our entry (popstate then closes the page).
    if (history.state?.settings === true) history.back();
    else setOpen(false);
  }, []);
  return { open, show, close };
}
