import { defineConfig } from "vite";
import { readFileSync } from "node:fs";

// The installed version shown in About comes from package.json. Only this one value is defined.
// No environment variables and no signing material are exposed to the frontend.
const appVersion = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).version as string;

export default defineConfig({
  clearScreen: false,
  define: {
    __APP_VERSION__: JSON.stringify(appVersion),
  },

  // Bound to IPv4 loopback explicitly, so the dev server is never reachable from the LAN.
  // Vite 6.4.6 or later is required (GHSA-p4f5-76q4-ffq7 covers network-exposed dev servers).
  server: {
    host: "127.0.0.1",
    port: 1420,
    strictPort: true,

    watch: {
      ignored: [
        "**/src-tauri/**",
        "**/target/**"
      ],
    },
  },

  preview: {
    host: "127.0.0.1",
    port: 1420,
    strictPort: true,
  },
});
