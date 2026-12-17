/// <reference types="vite/client" />

/** Application version, injected by Vite from package.json at build time */
declare const __APP_VERSION__: string;

/**
 * Env vars the frontend reads. Only VITE_-prefixed keys are exposed, and they
 * come from the gitignored repo-root .env (see `envDir` in vite.config.ts).
 */
interface ImportMetaEnv {
  /** Optional per-worktree page-title label, e.g. "devt 临时树 :5174". Dev only. */
  readonly VITE_INSTANCE_TITLE?: string;
}
