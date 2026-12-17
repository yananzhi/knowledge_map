import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "node:path";

const backendPort = parseInt(process.env.BACKEND_PORT || "3001", 10);
const frontendPort = parseInt(process.env.FRONTEND_PORT || "5173", 10);

// Read version from package.json for injection into frontend
const pkg = await import("./package.json", { assert: { type: "json" } }).then(m => m.default) as { version: string };

export default defineConfig({
  // Use relative paths so assets resolve correctly when loaded via
  // file:// protocol in Electron (loadFile), not just via HTTP dev server.
  base: "./",
  plugins: [react()],
  // Read .env from the repo root (gitignored) instead of packages/frontend, so
  // VITE_INSTANCE_TITLE — the per-worktree page-title label — lives next to the
  // port settings. Only VITE_-prefixed keys are exposed to the client.
  // NOTE: `define` is NOT substituted in dev mode by Vite 6 (verified with a
  // probe module: __APP_VERSION__ also passed through untouched), so the label
  // must travel via import.meta.env, which works in both dev and build.
  envDir: path.resolve(__dirname, "../.."),
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  resolve: {
    alias: {
      "@knowledge-world/shared": path.resolve(__dirname, "../shared/src/index.ts"),
    },
  },
  server: {
    host: "0.0.0.0",
    port: frontendPort,
    strictPort: true,
    proxy: {
      "/api": {
        target: `http://127.0.0.1:${backendPort}`,
        changeOrigin: true,
      },
    },
  },
});
