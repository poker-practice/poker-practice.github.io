import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

// Every file under `dir`, as site paths.
function publicFiles(dir: string, prefix = ""): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? publicFiles(p, `${prefix}${f}/`) : [`${prefix}${f}`];
  });
}

// Writes dist/sw.js (tools/service-worker.js) with this build's version and
// the files the app needs offline: the game page, its scripts (the bot
// worker and the river solver among them), styles, fonts and icons.
function serviceWorker(): Plugin {
  return {
    name: "service-worker",
    apply: "build",
    generateBundle(_, bundle) {
      const built = Object.keys(bundle).filter((f) => f !== "index.html");
      const pub = publicFiles("public");
      const page = bundle["index.html"];
      const html = page && page.type === "asset" ? String(page.source) : "";
      const files = ["/", ...[...built, ...pub].sort().map((f) => `/${f}`)];
      const version = createHash("sha256").update(JSON.stringify(files)).update(html).digest("hex").slice(0, 16);
      this.emitFile({
        type: "asset",
        fileName: "sw.js",
        source: readFileSync("tools/service-worker.js", "utf8")
          .replace("__VERSION__", JSON.stringify(version))
          .replace("__ASSETS__", JSON.stringify(files)),
      });
    },
  };
}

// Served from the root of https://poker-practice.github.io/ (an organization
// Pages site), so the default base ("/") is right.
export default defineConfig({
  plugins: [react(), serviceWorker()],
  // Module workers (the bot engine runs in one).
  worker: { format: "es" },
});
