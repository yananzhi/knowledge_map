import type { Transport } from "../transport.js";
import { defaultTransport } from "./transport.js";

// ---------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------

export async function apiHealth(transport: Transport = defaultTransport()): Promise<{ status: string; timestamp: string }> {
  return transport.request("health", { _url: "/api/health" }) as Promise<{ status: string; timestamp: string }>;
}

export interface BuildInfo {
  commit: string;
  version: string;
  buildTime: string;
}

/**
 * Fetch the build-time git commit / version / build timestamp from the backend.
 * Values are injected at bundle time (esbuild define) — see backend
 * src/build-info.ts. Returns "dev" for all fields when running unbundled (dev).
 */
export async function apiGetBuildInfo(transport: Transport = defaultTransport()): Promise<BuildInfo> {
  return transport.request("commit-id", { _url: "/api/commit-id" }) as Promise<BuildInfo>;
}
