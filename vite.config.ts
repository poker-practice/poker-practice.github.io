import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Served from the root of https://poker-practice.github.io/ (an organization
// Pages site), so the default base ("/") is right.
export default defineConfig({
  plugins: [react()],
  build: {
    rollupOptions: {
      // The game, and the temporary device-test page (/lab/, unlinked).
      input: { main: "index.html", lab: "lab/index.html" },
    },
  },
  // Module workers (the bot engine runs in one).
  worker: { format: "es" },
});
