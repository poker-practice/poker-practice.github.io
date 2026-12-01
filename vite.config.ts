import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Served from the root of https://poker-practice.github.io/ (an organization
// Pages site), so the default base ("/") is right.
export default defineConfig({
  plugins: [react()],
});
