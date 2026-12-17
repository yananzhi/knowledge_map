/**
 * Build info route — exposes the git commit / version / build time that were
 * injected at bundle time (see scripts/build-bundle.ts + src/build-info.ts).
 *
 * GET /api/commit-id → { commit, version, buildTime }
 *
 * Lets operators answer "which commit produced this running instance?" without
 * guessing from the package name. Surfaced in the frontend "关于" panel.
 */

import type { FastifyInstance } from "fastify";
import { BUILD_INFO } from "../build-info.js";

export async function buildInfoRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/commit-id", async () => {
    return BUILD_INFO;
  });
}
