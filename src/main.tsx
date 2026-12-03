import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App.tsx";
import "./standalone";
import { claimTab } from "./tabLock";
// The fonts ship with the app (they work offline): latin only, the weights
// the table uses. Licensed under the SIL Open Font License (in each package).
import "@fontsource/barlow-semi-condensed/latin-500.css";
import "@fontsource/barlow-semi-condensed/latin-600.css";
import "@fontsource/barlow-semi-condensed/latin-700.css";
import "@fontsource/roboto-condensed/latin-700.css";
import "./App.css";

// Play here, or wait while another tab plays (before the first render).
claimTab();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
