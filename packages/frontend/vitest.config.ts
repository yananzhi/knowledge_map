import { defineConfig } from "vitest/config";

// Read version from package.json (same as vite.config.ts)
const pkg = await import("./package.json", { assert: { type: "json" } }).then(m => m.default) as { version: string };

export default defineConfig({
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./vitest-setup.ts"],
    exclude: ["e2e/**", "node_modules/**"],
    // Use forks pool (one process per test file) for full isolation.
    // jsdom environments are heavy and have global state (DOM, localStorage,
    // timers) that can leak between test files under the threads pool, causing
    // flaky failures that don't reproduce when a single file runs alone.
    // Forks give each file a clean process. Capped to 4 concurrent processes
    // to avoid CPU contention under Node v20 (which starves waitFor timeouts).
    pool: "forks",
    poolOptions: {
      forks: {
        // Single fork: run all frontend test files sequentially.
        // KnowledgeMap tests spin up heavy D3 render loops in jsdom; even 2
        // concurrent processes starve the event loop under Node v20, pushing
        // waitFor / loadData past their timeouts and causing flaky failures
        // that don't reproduce when a single file runs alone. Serial execution
        // trades ~2x wall-clock (~50s vs ~25s) for deterministic timing.
        maxForks: 1,
        minForks: 1,
      },
    },
  },
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
});
