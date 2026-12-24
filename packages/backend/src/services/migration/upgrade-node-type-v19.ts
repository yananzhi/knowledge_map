import path from "node:path";
import fse from "fs-extra";
import { logWarn } from "../logger.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Recursively rewrite node.json under nodes/ (including _trash/) for V18 → V19:
 * page:exercise → page:quiz, _version → 19. Idempotent; HTML and all other fields stay untouched.
 */
async function migrateNodeJsonTree(dir: string, userId: string): Promise<void> {
  const entries = await fse.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const fullPath = path.join(dir, entry.name);
    const nodeJsonPath = path.join(fullPath, "node.json");
    if (await fse.pathExists(nodeJsonPath)) {
      let raw: unknown;
      try {
        raw = await fse.readJson(nodeJsonPath);
      } catch (err) {
        throw new Error(
          `data-migrators: unreadable node.json during V18→V19 at ${nodeJsonPath}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
      if (!isRecord(raw)) {
        throw new Error(`data-migrators: non-object node.json during V18→V19 at ${nodeJsonPath}`);
      }
      const next: Record<string, unknown> = { ...raw };
      let changed = false;
      if (next.node_type === "page:exercise") {
        next.node_type = "page:quiz";
        changed = true;
      }
      if (next._version !== 19) {
        next._version = 19;
        changed = true;
      }
      if (changed) {
        await fse.writeJson(nodeJsonPath, next, { spaces: 2 });
        if (raw.node_type === "page:exercise") {
          logWarn("data-migrators: V19 mapped legacy page:exercise to page:quiz", {
            userId,
            nodeId: entry.name,
            path: nodeJsonPath,
          });
        }
      }
    }
    await migrateNodeJsonTree(fullPath, userId);
  }
}

/**
 * V18 → V19: merge page:exercise into page:quiz across node.json (active + archived)
 * and bump map.json _version. map.json is written last so a failed run leaves the map at V18
 * and can be retried safely.
 */
export async function migrateV18ToV19(userId: string, dataDir: string): Promise<void> {
  const userDir = path.join(dataDir, userId);
  const nodesDir = path.join(userDir, "nodes");
  if (await fse.pathExists(nodesDir)) {
    await migrateNodeJsonTree(nodesDir, userId);
  }

  const mapPath = path.join(userDir, "map.json");
  if (!(await fse.pathExists(mapPath))) {
    throw new Error(`data-migrators: map.json missing during V18 to V19 for ${userId}`);
  }
  const map: unknown = await fse.readJson(mapPath);
  if (!isRecord(map)) {
    throw new Error(`data-migrators: non-object map.json during V18 to V19 for ${userId}`);
  }
  if (map._version !== 19) {
    await fse.writeJson(mapPath, { ...map, _version: 19 }, { spaces: 2 });
  }
}
