import { defineConfig, type Plugin } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// The engine lives in ../engine-prototype/src/engine for now; the app
// imports it through the $engine alias. Moving it into a workspace package
// is a later, mechanical step.
const engineDir = fileURLToPath(new URL("../engine-prototype/src/engine", import.meta.url));
const appDir = fileURLToPath(new URL(".", import.meta.url));

/**
 * Emits dist/sw.js from service-worker.js with this build's files and a
 * version taken from their contents, so the service worker keeps a copy of
 * exactly the deployed app. Build only: the dev server has no service worker.
 */
function serviceWorker(): Plugin {
  return {
    name: "playerr-service-worker",
    apply: "build",
    enforce: "post",
    generateBundle(_options, bundle) {
      const template = readFileSync(`${appDir}service-worker.js`, "utf8");
      const hash = createHash("sha256").update(template).update(readFileSync(`${appDir}index.html`));
      const files = ["/"]; // the page itself, as served for / and for share links
      for (const [name, out] of Object.entries(bundle).sort(([a], [b]) => a.localeCompare(b))) {
        hash.update(name).update(out.type === "chunk" ? out.code : out.source);
        if (name !== "index.html") files.push(`/${name}`);
      }
      for (const name of readdirSync(`${appDir}public`).filter((f) => !f.startsWith(".")).sort()) {
        hash.update(name).update(readFileSync(`${appDir}public/${name}`));
        files.push(`/${name}`);
      }
      const shell = { version: hash.digest("hex").slice(0, 12), files };
      this.emitFile({ type: "asset", fileName: "sw.js", source: template.replace("self.__PLAYERR_SHELL__", JSON.stringify(shell)) });
    },
  };
}

export default defineConfig({
  plugins: [svelte(), serviceWorker()],
  resolve: { alias: { $engine: engineDir } },
  worker: { format: "es" },
  server: { port: 5174, strictPort: true, fs: { allow: [".."] } },
  build: { target: "es2022" },
});
