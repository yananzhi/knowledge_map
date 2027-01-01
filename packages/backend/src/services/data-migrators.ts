import fse from "fs-extra";
import path from "node:path";
import {
  CURRENT_DATA_VERSION,
  SUPPORTED_DATA_VERSIONS,
  KnowledgeNodeV18Schema,
  MapRootSchema,
  NodeGuidanceSchema,
  MasteryV3Schema,
  LLMConfigSchema,
  UserConfigSchema,
} from "@knowledge-world/shared";
import { logWarn, logError } from "./logger.js";
import { backfillPrimaryHtmlFileTree } from "./map/primary-backfill.js";
import { upgradeNodeV1toV2 } from "./migration/pure.js";
import { migrateV17ToV18 } from "./migration/upgrade-map-v18.js";
import { migrateV18ToV19 } from "./migration/upgrade-node-type-v19.js";
import { MapIsolatedError, MapRecoveryPendingError } from "./concurrency/errors.js";
import { isMapIsolated } from "./concurrency/runtime-state.js";

// Re-export pure functions for backward compatibility
export {
  upgradeNodeV1toV2,
  upgradeNodeV2toV3,
  upgradeNodeV3toV4,
  upgradeNodeV4toV5,
  upgradeNodeV5toV6,
  upgradeNodeV6toV7,
  upgradeNodeV7toV8,
  upgradeNodeV8toV9,
  upgradeNodeV9toV10,
  upgradeNodeV10toV11,
  upgradeNodeDataToCurrent,
  upgradeSingleNodeData,
  upgradeSingleConfigData,
} from "./migration/pure.js";

// --- Types ---

export interface MigrationResult {
  success: boolean;
  fromVersion: number;
  toVersion: number;
  error?: string;
}

/** Minimal git operations surface that the migration orchestrator needs.
 *  Depends on THIS interface rather than the concrete GitStateService, so the
 *  migration layer does not import the git service at runtime (no dependency
 *  ring). Callers construct the git service and pass it in. */
export interface MigrationGitOps {
  ensureRepo(userId: string): Promise<void>;
  autoCommit(userId: string, message: string): Promise<{ fullHash: string }>;
  resetToCommit(userId: string, commitHash: string): Promise<void>;
}

// --- IO migrator layer (disk operations) ---

type Migrator = (userId: string, dataDir: string) => Promise<void>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// --- V1 → V2 migrator ---

async function migrateV1ToV2(userId: string, dataDir: string): Promise<void> {
  const userDir = path.join(dataDir, userId);
  const nodesDir = path.join(userDir, "nodes");

  // 1. Migrate all node.json files (including _trash/)
  if (await fse.pathExists(nodesDir)) {
    await migrateAllNodeJson(nodesDir);
  }

  // 2. Migrate config.json: { llm } → { llms, active_llm }
  const configPath = path.join(userDir, "config.json");
  if (await fse.pathExists(configPath)) {
    await migrateConfigJson(configPath);
  }

  // 3. Update map.json _version = 2
  const mapPath = path.join(userDir, "map.json");
  if (await fse.pathExists(mapPath)) {
    const mapData = await fse.readJson(mapPath);
    mapData._version = 2;
    await fse.writeJson(mapPath, mapData, { spaces: 2 });
  }
}

/** Recursively migrate all node.json files under a directory (including _trash/) */
async function migrateAllNodeJson(dir: string): Promise<void> {
  const entries = await fse.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      // Check for node.json inside this directory
      const nodeJsonPath = path.join(fullPath, "node.json");
      if (await fse.pathExists(nodeJsonPath)) {
        await migrateSingleNodeJson(nodeJsonPath);
      }
      // Recurse into subdirectories (e.g., _trash/{nodeId}/)
      await migrateAllNodeJson(fullPath);
    }
  }
}

/** Migrate a single node.json using the pure-function V1→V2 migration */
async function migrateSingleNodeJson(nodeJsonPath: string): Promise<void> {
  try {
    const data = await fse.readJson(nodeJsonPath);
    const migrated = upgradeNodeV1toV2(data);
    // Stamp _version
    migrated._version = CURRENT_DATA_VERSION;
    // Validate against the pre-V19 schema (still allows legacy page:exercise until V18→V19).
    const parsed = KnowledgeNodeV18Schema.safeParse(migrated);
    if (parsed.success) {
      await fse.writeJson(nodeJsonPath, parsed.data, { spaces: 2 });
    } else {
      logWarn("data-migrators: skipping node.json that fails validation after migration", {
        path: nodeJsonPath,
        issues: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
      });
    }
  } catch (err) {
    logWarn("data-migrators: failed to migrate node.json", {
      path: nodeJsonPath,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

/** Migrate config.json from old { llm } format to new { llms, active_llm } format */
async function migrateConfigJson(configPath: string): Promise<void> {
  try {
    const data = await fse.readJson(configPath);

    if (!data?.llm || data.llms || (typeof data._version === "number" && data._version > 1)) return;
    const oldLlm = LLMConfigSchema.safeParse(data.llm);
    if (!oldLlm.success) return;
    data.llms = { default: oldLlm.data };
    data.active_llm = "default";
    delete data.llm;
    data._version = 2;

    // Validate before writing
    const parsed = UserConfigSchema.safeParse(data);
    if (parsed.success) {
      await fse.writeJson(configPath, parsed.data, { spaces: 2 });
    } else {
      logWarn("data-migrators: config.json fails validation after migration", {
        issues: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
      });
    }
  } catch (err) {
    logWarn("data-migrators: failed to migrate config.json", {
      path: configPath,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

// --- V2 → V3 migrator ---

async function migrateV2ToV3(userId: string, dataDir: string): Promise<void> {
  const userDir = path.join(dataDir, userId);
  const nodesDir = path.join(userDir, "nodes");

  // 1. Migrate all mastery.json files (including _trash/)
  if (await fse.pathExists(nodesDir)) {
    await migrateAllMasteryJsonV3(nodesDir);
  }

  // 2. Update map.json _version = 3
  const mapPath = path.join(userDir, "map.json");
  if (await fse.pathExists(mapPath)) {
    const mapData = await fse.readJson(mapPath);
    mapData._version = 3;
    await fse.writeJson(mapPath, mapData, { spaces: 2 });
  }
}

/** Recursively migrate all mastery.json files under a directory (including _trash/) */
async function migrateAllMasteryJsonV3(dir: string): Promise<void> {
  const entries = await fse.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const masteryPath = path.join(fullPath, "mastery.json");
      if (await fse.pathExists(masteryPath)) {
        await migrateSingleMasteryJsonV3(masteryPath);
      }
      // Recurse into subdirectories (e.g., _trash/{nodeId}/)
      await migrateAllMasteryJsonV3(fullPath);
    }
  }
}

/** Migrate a single mastery.json: add missing V3 fields with defaults */
async function migrateSingleMasteryJsonV3(masteryPath: string): Promise<void> {
  try {
    const data = await fse.readJson(masteryPath);
    let changed = false;

    // Add missing V3 fields with defaults (idempotent: check if field exists)
    if (data.quiz_count === undefined) { data.quiz_count = 0; changed = true; }
    if (data.last_quiz_at === undefined) { /* optional, don't set default */ }
    if (data.concepts === undefined) { data.concepts = []; changed = true; }

    // Stamp _version = 3
    if (data._version !== 3) { data._version = 3; changed = true; }

    if (changed) {
      // Validate against V3 MasterySchema before writing
      const parsed = MasteryV3Schema.safeParse(data);
      if (parsed.success) {
        await fse.writeJson(masteryPath, parsed.data, { spaces: 2 });
      } else {
        logWarn("data-migrators: skipping mastery.json that fails V3 validation", {
          path: masteryPath,
          issues: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
        });
      }
    }
  } catch (err) {
    logWarn("data-migrators: failed to migrate mastery.json", {
      path: masteryPath,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

// --- V3 → V4: Add review_animation_mode to content_gen ---

async function migrateV3ToV4(userId: string, dataDir: string): Promise<void> {
  const userDir = path.join(dataDir, userId);

  // 1. Migrate config.json: add review_animation_mode to content_gen
  const configPath = path.join(userDir, "config.json");
  if (await fse.pathExists(configPath)) {
    try {
      const configData = await fse.readJson(configPath);
      if (configData.content_gen && !("review_animation_mode" in configData.content_gen)) {
        configData.content_gen.review_animation_mode = "auto";
      } else if (!configData.content_gen) {
        configData.content_gen = { intro_generation_mode: "simple", review_animation_mode: "auto" };
      }
      await fse.writeJson(configPath, configData, { spaces: 2 });
    } catch (err) {
      logWarn("data-migrators: failed to migrate config.json V3→V4", {
        userId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 2. Update map.json _version = 4
  const mapPath = path.join(userDir, "map.json");
  if (await fse.pathExists(mapPath)) {
    try {
      const mapData = await fse.readJson(mapPath);
      mapData._version = 4;
      await fse.writeJson(mapPath, mapData, { spaces: 2 });
    } catch (err) {
      logWarn("data-migrators: failed to update map.json version V3→V4", {
        userId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

// --- V4 → V5: Add privacyPolicyAccepted to config.json ---

async function migrateV4ToV5(userId: string, dataDir: string): Promise<void> {
  const userDir = path.join(dataDir, userId);

  // 1. Migrate config.json: add privacyPolicyAccepted field
  const configPath = path.join(userDir, "config.json");
  if (await fse.pathExists(configPath)) {
    try {
      const configData = await fse.readJson(configPath);
      // Idempotent: only add if missing
      if (configData.privacyPolicyAccepted === undefined) {
        configData.privacyPolicyAccepted = false;
      }
      await fse.writeJson(configPath, configData, { spaces: 2 });
    } catch (err) {
      logWarn("data-migrators: failed to migrate config.json V4→V5", {
        userId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 2. Update map.json _version = 5
  const mapPath = path.join(userDir, "map.json");
  if (await fse.pathExists(mapPath)) {
    try {
      const mapData = await fse.readJson(mapPath);
      mapData._version = 5;
      await fse.writeJson(mapPath, mapData, { spaces: 2 });
    } catch (err) {
      logWarn("data-migrators: failed to update map.json version V4→V5", {
        userId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

// --- V5 → V6: Fix map.json ref format + deduplicate children ---

async function migrateV5ToV6(userId: string, dataDir: string): Promise<void> {
  const userDir = path.join(dataDir, userId);
  const mapPath = path.join(userDir, "map.json");

  if (await fse.pathExists(mapPath)) {
    try {
      const mapData = await fse.readJson(mapPath);

      // Fix ref format: nodes/{id}.json → nodes/{id}/node.json
      if (Array.isArray(mapData.children)) {
        for (const child of mapData.children) {
          if (typeof child.ref === "string" && /^nodes\/[^/]+\.json$/.test(child.ref)) {
            child.ref = `nodes/${child.id}/node.json`;
          }
        }

        // Deduplicate children by id (keep last occurrence = newer ref format)
        const seen = new Map<string, number>();
        const deduped: typeof mapData.children = [];
        for (const child of mapData.children) {
          if (seen.has(child.id)) {
            deduped[seen.get(child.id)!] = child;
          } else {
            seen.set(child.id, deduped.length);
            deduped.push(child);
          }
        }
        mapData.children = deduped;
      }

      mapData._version = 6;
      await fse.writeJson(mapPath, mapData, { spaces: 2 });
    } catch (err) {
      logWarn("data-migrators: failed to migrate map.json V5→V6", {
        userId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

// --- V6 → V7: Embed guidance.json into node.json guidance field ---

async function migrateV6ToV7(userId: string, dataDir: string): Promise<void> {
  const userDir = path.join(dataDir, userId);
  const nodesDir = path.join(userDir, "nodes");

  // 1. Merge guidance.json into each node.json (including _trash/)
  if (await fse.pathExists(nodesDir)) {
    await migrateAllNodeJsonV7(nodesDir);
  }

  // 2. Update map.json _version = 7
  const mapPath = path.join(userDir, "map.json");
  if (await fse.pathExists(mapPath)) {
    try {
      const mapData = await fse.readJson(mapPath);
      mapData._version = 7;
      await fse.writeJson(mapPath, mapData, { spaces: 2 });
    } catch (err) {
      logWarn("data-migrators: failed to update map.json version V6→V7", {
        userId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/** Recursively merge guidance.json into node.json under a directory (including _trash/) */
async function migrateAllNodeJsonV7(dir: string): Promise<void> {
  const entries = await fse.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const nodeJsonPath = path.join(fullPath, "node.json");
      if (await fse.pathExists(nodeJsonPath)) {
        const guidanceJsonPath = path.join(fullPath, "guidance.json");
        await migrateSingleNodeJsonV7(nodeJsonPath, guidanceJsonPath);
      }
      // Recurse into subdirectories (e.g., _trash/{nodeId}/)
      await migrateAllNodeJsonV7(fullPath);
    }
  }
}

/** Merge guidance.json (if any) into node.json.guidance, then stamp _version = 7.
 *  Idempotent: if guidance.json is absent, only stamps _version. If guidance.json
 *  fails validation, it is left on disk (harmless orphan) and node.json still upgrades. */
async function migrateSingleNodeJsonV7(nodeJsonPath: string, guidanceJsonPath: string): Promise<void> {
  try {
    const nodeData = await fse.readJson(nodeJsonPath);

    // Merge guidance.json into node.guidance if present and valid
    let mergedGuidance = false;
    if (await fse.pathExists(guidanceJsonPath)) {
      try {
        const guidanceRaw = await fse.readJson(guidanceJsonPath);
        const parsed = NodeGuidanceSchema.safeParse(guidanceRaw);
        if (parsed.success) {
          nodeData.guidance = parsed.data;
          mergedGuidance = true;
        } else {
          logWarn("data-migrators: skipping corrupt guidance.json during V6→V7 (kept on disk)", {
            path: guidanceJsonPath,
            issues: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
          });
        }
      } catch (err) {
        logWarn("data-migrators: failed to read guidance.json during V6→V7", {
          path: guidanceJsonPath,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // Stamp _version = 7
    nodeData._version = 7;

    // Validate against V7 schema before writing (V18 snapshot still allows legacy page:exercise).
    const parsed = KnowledgeNodeV18Schema.safeParse(nodeData);
    if (parsed.success) {
      await fse.writeJson(nodeJsonPath, parsed.data, { spaces: 2 });
      // Only remove guidance.json after a successful merge + write
      if (mergedGuidance) {
        try {
          await fse.remove(guidanceJsonPath);
        } catch (err) {
          logWarn("data-migrators: failed to remove guidance.json after merge", {
            path: guidanceJsonPath,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      }
    } else {
      logWarn("data-migrators: skipping node.json that fails V7 validation after migration", {
        path: nodeJsonPath,
        issues: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
      });
    }
  } catch (err) {
    logWarn("data-migrators: failed to migrate node.json V6→V7", {
      path: nodeJsonPath,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

// --- V7 → V8: Add language field to config.json + bump node _version to 8 ---

async function migrateV7ToV8(userId: string, dataDir: string): Promise<void> {
  const userDir = path.join(dataDir, userId);

  // 1. Migrate config.json: add language field
  const configPath = path.join(userDir, "config.json");
  if (await fse.pathExists(configPath)) {
    try {
      const configData = await fse.readJson(configPath);
      // Idempotent: only add if missing
      if (configData.language === undefined) {
        configData.language = "zh-CN";
      }
      // Validate before writing
      const parsed = UserConfigSchema.safeParse(configData);
      if (parsed.success) {
        await fse.writeJson(configPath, parsed.data, { spaces: 2 });
      } else {
        logWarn("data-migrators: config.json fails validation after V7→V8 migration", {
          issues: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
        });
      }
    } catch (err) {
      logWarn("data-migrators: failed to migrate config.json V7→V8", {
        userId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 2. Bump all node.json _version to 8 (including _trash/)
  const nodesDir = path.join(userDir, "nodes");
  if (await fse.pathExists(nodesDir)) {
    await migrateAllNodeJsonV8(nodesDir);
  }

  // 3. Update map.json _version = 8
  const mapPath = path.join(userDir, "map.json");
  if (await fse.pathExists(mapPath)) {
    try {
      const mapData = await fse.readJson(mapPath);
      mapData._version = 8;
      await fse.writeJson(mapPath, mapData, { spaces: 2 });
    } catch (err) {
      logWarn("data-migrators: failed to update map.json version V7→V8", {
        userId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/** Recursively stamp _version = 8 on all node.json files under a directory */
async function migrateAllNodeJsonV8(dir: string): Promise<void> {
  const entries = await fse.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const nodeJsonPath = path.join(fullPath, "node.json");
      if (await fse.pathExists(nodeJsonPath)) {
        await migrateSingleNodeJsonV8(nodeJsonPath);
      }
      await migrateAllNodeJsonV8(fullPath);
    }
  }
}

/** Stamp _version = 8 on a single node.json (idempotent) */
async function migrateSingleNodeJsonV8(nodeJsonPath: string): Promise<void> {
  try {
    const nodeData = await fse.readJson(nodeJsonPath);
    if (nodeData._version !== 8) {
      nodeData._version = 8;
      await fse.writeJson(nodeJsonPath, nodeData, { spaces: 2 });
    }
  } catch (err) {
    logWarn("data-migrators: failed to stamp node.json _version V7→V8", {
      path: nodeJsonPath,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

// --- V8 → V9: Add self_check_mode to content_gen (page-gen Playwright 自检开关) ---

async function migrateV8ToV9(userId: string, dataDir: string): Promise<void> {
  const userDir = path.join(dataDir, userId);

  // 1. Migrate config.json: add self_check_mode to content_gen
  const configPath = path.join(userDir, "config.json");
  if (await fse.pathExists(configPath)) {
    try {
      const configData = await fse.readJson(configPath);
      // Idempotent: only add if missing
      if (configData.content_gen && !("self_check_mode" in configData.content_gen)) {
        configData.content_gen.self_check_mode = "auto";
      } else if (!configData.content_gen) {
        configData.content_gen = {
          intro_generation_mode: "simple",
          review_animation_mode: "auto",
          page_generation_style: "diagram",
          self_check_mode: "auto",
        };
      }
      // Validate before writing
      const parsed = UserConfigSchema.safeParse(configData);
      if (parsed.success) {
        await fse.writeJson(configPath, parsed.data, { spaces: 2 });
      } else {
        logWarn("data-migrators: config.json fails validation after V8→V9 migration", {
          issues: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
        });
      }
    } catch (err) {
      logWarn("data-migrators: failed to migrate config.json V8→V9", {
        userId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 2. Update map.json _version = 9
  const mapPath = path.join(userDir, "map.json");
  if (await fse.pathExists(mapPath)) {
    try {
      const mapData = await fse.readJson(mapPath);
      mapData._version = 9;
      await fse.writeJson(mapPath, mapData, { spaces: 2 });
    } catch (err) {
      logWarn("data-migrators: failed to update map.json version V8→V9", {
        userId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 3. Bump all node.json _version to 9 (including _trash/) — 保持 node._version 与 CURRENT 一致
  const nodesDir = path.join(userDir, "nodes");
  if (await fse.pathExists(nodesDir)) {
    await migrateAllNodeJsonV9(nodesDir);
  }
}

/** Recursively stamp _version = 9 on all node.json files under a directory */
async function migrateAllNodeJsonV9(dir: string): Promise<void> {
  const entries = await fse.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const nodeJsonPath = path.join(fullPath, "node.json");
      if (await fse.pathExists(nodeJsonPath)) {
        await migrateSingleNodeJsonV9(nodeJsonPath);
      }
      await migrateAllNodeJsonV9(fullPath);
    }
  }
}

/** Stamp _version = 9 on a single node.json (idempotent) */
async function migrateSingleNodeJsonV9(nodeJsonPath: string): Promise<void> {
  try {
    const nodeData = await fse.readJson(nodeJsonPath);
    if (nodeData._version !== 9) {
      nodeData._version = 9;
      await fse.writeJson(nodeJsonPath, nodeData, { spaces: 2 });
    }
  } catch (err) {
    logWarn("data-migrators: failed to stamp node.json _version V8→V9", {
      path: nodeJsonPath,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

// --- V9 → V10: 版本号对齐（无结构变化） ---

async function migrateV9ToV10(userId: string, dataDir: string): Promise<void> {
  const userDir = path.join(dataDir, userId);

  // 1. Update map.json _version = 10
  const mapPath = path.join(userDir, "map.json");
  if (await fse.pathExists(mapPath)) {
    try {
      const mapData = await fse.readJson(mapPath);
      mapData._version = 10;
      await fse.writeJson(mapPath, mapData, { spaces: 2 });
    } catch (err) {
      logWarn("data-migrators: failed to update map.json version V9→V10", {
        userId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 2. Bump all node.json _version to 10 (including _trash/) — 保持 node._version 与 CURRENT 一致
  const nodesDir = path.join(userDir, "nodes");
  if (await fse.pathExists(nodesDir)) {
    await migrateAllNodeJsonV10(nodesDir);
  }
}

/** Recursively stamp _version = 10 on all node.json files under a directory */
async function migrateAllNodeJsonV10(dir: string): Promise<void> {
  const entries = await fse.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const nodeJsonPath = path.join(fullPath, "node.json");
      if (await fse.pathExists(nodeJsonPath)) {
        await migrateSingleNodeJsonV10(nodeJsonPath);
      }
      await migrateAllNodeJsonV10(fullPath);
    }
  }
}

/** Stamp _version = 10 on a single node.json (idempotent) */
async function migrateSingleNodeJsonV10(nodeJsonPath: string): Promise<void> {
  try {
    const nodeData = await fse.readJson(nodeJsonPath);
    if (nodeData._version !== 10) {
      nodeData._version = 10;
      await fse.writeJson(nodeJsonPath, nodeData, { spaces: 2 });
    }
  } catch (err) {
    logWarn("data-migrators: failed to stamp node.json _version V9→V10", {
      path: nodeJsonPath,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

// --- V10 → V11: 版本号对齐（config.json LLM schema 扩展 protocol/proxy_url，无结构变化） ---

async function migrateV10ToV11(userId: string, dataDir: string): Promise<void> {
  const userDir = path.join(dataDir, userId);

  // 1. Update map.json _version = 11
  const mapPath = path.join(userDir, "map.json");
  if (await fse.pathExists(mapPath)) {
    try {
      const mapData = await fse.readJson(mapPath);
      mapData._version = 11;
      await fse.writeJson(mapPath, mapData, { spaces: 2 });
    } catch (err) {
      logWarn("data-migrators: failed to update map.json version V10→V11", {
        userId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 2. Bump all node.json _version to 11 (including _trash/) — 保持 node._version 与 CURRENT 一致
  const nodesDir = path.join(userDir, "nodes");
  if (await fse.pathExists(nodesDir)) {
    await migrateAllNodeJsonToVersion(nodesDir, 11);
  }
}

// --- V11 → V12: 版本号对齐（config.json LLM schema 扩展 openai_store，无结构变化） ---

async function migrateV11ToV12(userId: string, dataDir: string): Promise<void> {
  const userDir = path.join(dataDir, userId);

  // 1. Update map.json _version = 12
  const mapPath = path.join(userDir, "map.json");
  if (await fse.pathExists(mapPath)) {
    try {
      const mapData = await fse.readJson(mapPath);
      mapData._version = 12;
      await fse.writeJson(mapPath, mapData, { spaces: 2 });
    } catch (err) {
      logWarn("data-migrators: failed to update map.json version V11→V12", {
        userId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 2. Bump all node.json _version to 12 (including _trash/) — 保持 node._version 与 CURRENT 一致
  const nodesDir = path.join(userDir, "nodes");
  if (await fse.pathExists(nodesDir)) {
    await migrateAllNodeJsonToVersion(nodesDir, 12);
  }
}

// --- V12 → V13: 删除旧双开关字段（content_gen.batch_mode / guided_learning，Phase6 平台化） ---

async function migrateV12ToV13(userId: string, dataDir: string): Promise<void> {
  const userDir = path.join(dataDir, userId);

  // 1. Update map.json _version = 13
  const mapPath = path.join(userDir, "map.json");
  if (await fse.pathExists(mapPath)) {
    try {
      const mapData = await fse.readJson(mapPath);
      mapData._version = 13;
      await fse.writeJson(mapPath, mapData, { spaces: 2 });
    } catch (err) {
      logWarn("data-migrators: failed to update map.json version V12→V13", {
        userId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 2. Scrub retired switches from config.json (idempotent; missing file → skip).
  // Lazy migration (upgradeSingleConfigData) covers reads; this keeps stored files clean.
  const configPath = path.join(userDir, "config.json");
  if (await fse.pathExists(configPath)) {
    try {
      const configData = await fse.readJson(configPath);
      const contentGen = (configData as Record<string, unknown>).content_gen as Record<string, unknown> | undefined;
      if (contentGen && typeof contentGen === "object" && ("batch_mode" in contentGen || "guided_learning" in contentGen)) {
        delete contentGen.batch_mode;
        delete contentGen.guided_learning;
        await fse.writeJson(configPath, configData, { spaces: 2 });
      }
    } catch (err) {
      logWarn("data-migrators: failed to scrub retired switches V12→V13", {
        userId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 3. Bump all node.json _version to 13 (including _trash/) — 保持 node._version 与 CURRENT 一致
  const nodesDir = path.join(userDir, "nodes");
  if (await fse.pathExists(nodesDir)) {
    await migrateAllNodeJsonToVersion(nodesDir, 13);
  }
}

// --- V13 → V14: node.json 新增 primary_html_file（显式页面绑定） ---

/**
 * V13 → V14：node.json 新增字段 `primary_html_file`（显式页面绑定）。
 *
 * 本函数只做**版本推进**（map.json 与所有 node.json 的 `_version` = 14）。
 * **存量回填不在这里**：算"派生主文件"必须读磁盘（`pickPrimaryHtmlFile`），
 * 设计上放在 `upgradeUserData` 的节点循环内、**节点写盘之后**调用 `backfillPrimaryHtmlFile`
 * （见 plan/tmp/2026-09-19-primary-binding-field-design.md §5 ②）。
 * 只跑到本函数的结果 = `_version=14` + 字段缺失/null ⇒ 读侧回落派生规则 ⇒ **零行为变化**。
 */
async function migrateV13ToV14(userId: string, dataDir: string): Promise<void> {
  const userDir = path.join(dataDir, userId);

  const mapPath = path.join(userDir, "map.json");
  if (await fse.pathExists(mapPath)) {
    try {
      const mapData = await fse.readJson(mapPath);
      mapData._version = 14;
      await fse.writeJson(mapPath, mapData, { spaces: 2 });
    } catch (err) {
      logWarn("data-migrators: failed to update map.json version V13→V14", {
        userId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const nodesDir = path.join(userDir, "nodes");
  if (await fse.pathExists(nodesDir)) {
    await migrateAllNodeJsonToVersion(nodesDir, 14);
  }
}

/** Recursively stamp _version = target on all node.json files under a directory */
async function migrateAllNodeJsonToVersion(dir: string, target: number): Promise<void> {  const entries = await fse.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const nodeJsonPath = path.join(fullPath, "node.json");
      if (await fse.pathExists(nodeJsonPath)) {
        await migrateSingleNodeJsonToVersion(nodeJsonPath, target);
      }
      await migrateAllNodeJsonToVersion(fullPath, target);
    }
  }
}

/** Stamp _version = target on a single node.json (idempotent) */
async function migrateSingleNodeJsonToVersion(nodeJsonPath: string, target: number): Promise<void> {
  try {
    const nodeData: unknown = await fse.readJson(nodeJsonPath);
    if (!nodeData || typeof nodeData !== "object" || Array.isArray(nodeData)) {
      logWarn("data-migrators: skipping non-object node.json while stamping version", { path: nodeJsonPath, target });
      return;
    }
    if ("_version" in nodeData && typeof nodeData._version === "number" && nodeData._version >= target) return;
    await fse.writeJson(nodeJsonPath, { ...nodeData, _version: target }, { spaces: 2 });
  } catch (err) {
    logWarn("data-migrators: failed to stamp node.json _version", {
      path: nodeJsonPath,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

// --- V14 → V15: node.json 新增 link_target（软链接指针，见 plan/softlink） ---

/**
 * V14 → V15：node.json 新增字段 `link_target`（软链接指针）。
 *
 * 本函数做两件事（所有 node.json 含 `_trash/`，再是 map.json）：
 *  1. 缺 `link_target` 键 ⇒ 补 `null`（V15 之前不可能有 link，非空值若出现则保留）；
 *  2. `_version` 盖戳 15。
 * 缺字段即真节点语义，补 null 后解析期默认值与落盘值一致 ⇒ 零行为变化。
 * 幂等（两处都先比对，内容一致不写盘；非对象文件跳过并 warn）。
 *
 * 顺序：先 nodes、后 map。崩溃窗口分析：若在 nodes 写盘后、map 盖戳前崩溃，
 * 重启后读 map 仍是 14 ⇒ 整链重跑，nodes 侧 dirty-check 跳过、map 补盖 ⇒ 自愈。
 * 反之（先 map 后 nodes）会留下 map=15/nodes=14 的分裂态，而短路逻辑只看 map，
 * 分裂后 nodes 永不被重访。见 link-migrate-review.test.ts R8。
 */
async function migrateV14ToV15(userId: string, dataDir: string): Promise<void> {
  const userDir = path.join(dataDir, userId);

  const nodesDir = path.join(userDir, "nodes");
  if (await fse.pathExists(nodesDir)) {
    await migrateAllNodeJsonV14ToV15(nodesDir, userId);
  }

  const mapPath = path.join(userDir, "map.json");
  if (await fse.pathExists(mapPath)) {
    try {
      const mapData = await fse.readJson(mapPath);
      if (mapData === null || typeof mapData !== "object" || Array.isArray(mapData)) {
        logWarn("data-migrators: failed to update map.json version V14→V15", {
          userId,
          err: "map.json is not an object, skipped",
        });
        return;
      }
      if (mapData._version !== 15) {
        mapData._version = 15;
        await fse.writeJson(mapPath, mapData, { spaces: 2 });
      }
    } catch (err) {
      logWarn("data-migrators: failed to update map.json version V14→V15", {
        userId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/** 递归补 `link_target: null` + 盖戳 15（内容一致不写盘，保证幂等；非对象跳过并 warn）。 */
async function migrateAllNodeJsonV14ToV15(dir: string, userId: string): Promise<void> {
  const entries = await fse.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const nodeJsonPath = path.join(fullPath, "node.json");
      if (await fse.pathExists(nodeJsonPath)) {
        try {
          const nodeData = await fse.readJson(nodeJsonPath);
          if (nodeData === null || typeof nodeData !== "object" || Array.isArray(nodeData)) {
            logWarn("data-migrators: failed to migrate node.json V14→V15", {
              userId,
              path: nodeJsonPath,
              err: "node.json is not an object (null/array), skipped",
            });
          } else {
            let dirty = false;
            if (!("link_target" in nodeData)) {
              nodeData.link_target = null;
              dirty = true;
            }
            if (typeof nodeData._version !== "number" || nodeData._version < 15) {
              nodeData._version = 15;
              dirty = true;
            }
            if (dirty) {
              await fse.writeJson(nodeJsonPath, nodeData, { spaces: 2 });
            }
          }
        } catch (err) {
          logWarn("data-migrators: failed to migrate node.json V14→V15", {
            userId,
            path: nodeJsonPath,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      }
      await migrateAllNodeJsonV14ToV15(fullPath, userId);
    }
  }
}

/** Settings use their own version and are migrated by ConfigService under the settings lock. */
async function stampSettingsVersion(userId: string, dataDir: string, target: 16 | 20): Promise<void> {
  const userDir = path.join(dataDir, userId);
  const nodesDir = path.join(userDir, "nodes");
  if (await fse.pathExists(nodesDir)) await migrateAllNodeJsonToVersion(nodesDir, target);
  const mapPath = path.join(userDir, "map.json");
  if (await fse.pathExists(mapPath)) {
    const map: unknown = await fse.readJson(mapPath);
    if (!map || typeof map !== "object" || Array.isArray(map)) {
      logWarn("data-migrators: skipping non-object map.json", { userId, target });
      return;
    }
    await fse.writeJson(mapPath, { ...map, _version: target }, { spaces: 2 });
  }
}

/** V16 to V17 adds note support; legacy node fields remain unchanged. */
async function migrateV16ToV17(userId: string, dataDir: string): Promise<void> {
  const userDir = path.join(dataDir, userId);
  const nodesDir = path.join(userDir, "nodes");
  if (await fse.pathExists(nodesDir)) await migrateAllNodeJsonToV17(nodesDir, userId);

  const mapPath = path.join(userDir, "map.json");
  if (!(await fse.pathExists(mapPath))) {
    throw new Error(`data-migrators: map.json missing during V16 to V17 for ${userId}`);
  }
  const map: unknown = await fse.readJson(mapPath);
  if (!isRecord(map)) {
    logWarn("data-migrators: skipping non-object map.json V16→V17", { userId });
    return;
  }
  const upgradedMap = { ...map, _version: 17 };
  // Pre-V2 map files (a bare `{ branches: [...] }` placeholder left by very
  // old fixtures/data) never had a MapRoot shape. Do not turn a file that was
  // already unreadable at V16 into a V17-only migration failure; real V16
  // roots still have to validate before we stamp the new version.
  const looksLikeMapRoot = "children" in map || "id" in map || "label" in map;
  if (looksLikeMapRoot && !MapRootSchema.safeParse(upgradedMap).success) {
    throw new Error(`data-migrators: map.json failed V17 validation during V16 to V17 for ${userId}`);
  }
  if (map._version !== 17) {
    await fse.writeJson(mapPath, upgradedMap, { spaces: 2 });
  }
}

/** Stamp legacy nodes only after each file is readable; propagate errors to trigger snapshot rollback. */
async function migrateAllNodeJsonToV17(dir: string, userId: string): Promise<void> {
  const entries = await fse.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const fullPath = path.join(dir, entry.name);
    const nodeJsonPath = path.join(fullPath, "node.json");
    if (await fse.pathExists(nodeJsonPath)) {
      let nodeData: unknown;
      let readable = false;
      try {
        nodeData = await fse.readJson(nodeJsonPath);
        readable = true;
      } catch (err) {
        logWarn("data-migrators: failed to read node.json V16→V17, skipped", {
          userId,
          path: nodeJsonPath,
          err: err instanceof Error ? err.message : String(err),
        });
      }
      if (readable) {
        if (!isRecord(nodeData)) {
          // Preserve the legacy fail-open behavior: an array/null node.json
          // was never rewritten by earlier migrators and must not block the
          // rest of the map. (Downstream primary-backfill still rejects null,
          // which the existing R7 LIM test locks in.)
          logWarn("data-migrators: skipping non-object node.json while stamping V17", {
            userId,
            path: nodeJsonPath,
          });
        } else {
          const upgradedNode = { ...nodeData, _version: 17 };
          if (!KnowledgeNodeV18Schema.safeParse(upgradedNode).success) {
            throw new Error(`data-migrators: node.json failed V17 validation during V16 to V17 at ${nodeJsonPath}`);
          }
          if (!("_version" in nodeData) || typeof nodeData._version !== "number" || nodeData._version < 17) {
            await fse.writeJson(nodeJsonPath, upgradedNode, { spaces: 2 });
          }
        }
      }
    }
    await migrateAllNodeJsonToV17(fullPath, userId);
  }
}

// --- Migrator registry ---

const migrators: Record<number, Migrator> = {
  1: migrateV1ToV2,
  2: migrateV2ToV3,
  3: migrateV3ToV4,
  4: migrateV4ToV5,
  5: migrateV5ToV6,
  6: migrateV6ToV7,
  7: migrateV7ToV8,
  8: migrateV8ToV9,
  9: migrateV9ToV10,
  10: migrateV10ToV11,
  11: migrateV11ToV12,
  12: migrateV12ToV13,
  13: migrateV13ToV14,
  14: migrateV14ToV15,
  15: (userId, dataDir) => stampSettingsVersion(userId, dataDir, 16),
  16: migrateV16ToV17,
  17: migrateV17ToV18,
  18: migrateV18ToV19,
  19: (userId, dataDir) => stampSettingsVersion(userId, dataDir, 20),
};

// --- Public API ---

/** Read the data version from a user's map.json. Returns 1 if _version is missing. */
export async function readDataVersion(userId: string, dataDir: string): Promise<number> {
  const mapPath = path.join(dataDir, userId, "map.json");
  try {
    const raw = await fse.readJson(mapPath);
    return typeof raw._version === "number" ? raw._version : 1;
  } catch {
    return 1;
  }
}

/** 清掉 map.json 上的 `_migration_failed` 标记（幂等；不存在时不写盘）。 */
async function clearMigrationFailedFlag(userId: string, dataDir: string): Promise<void> {
  const mapPath = path.join(dataDir, userId, "map.json");
  try {
    if (!(await fse.pathExists(mapPath))) return;
    const mapData = (await fse.readJson(mapPath)) as Record<string, unknown>;
    if (mapData._migration_failed !== true) return;
    delete mapData._migration_failed;
    await fse.writeJson(mapPath, mapData, { spaces: 2 });
    logWarn("data-migrators: cleared stale _migration_failed flag", { userId });
  } catch (err) {
    logWarn("data-migrators: failed to clear _migration_failed flag", {
      userId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Upgrade a single user's data from its current version to CURRENT_DATA_VERSION.
 * Uses Git for rollback on failure: snapshots before migration, resets on error.
 * Only supports sequential upgrades (1→2→3, not 1→3).
 */
export async function upgradeUserData(
  userId: string,
  dataDir: string,
  gitService: MigrationGitOps,
): Promise<MigrationResult> {
  const fromVersion = await readDataVersion(userId, dataDir);
  if (isMapIsolated(path.join(dataDir, userId))) {
    return { success: false, fromVersion, toVersion: CURRENT_DATA_VERSION, error: "Map is isolated for transaction recovery" };
  }

  if (fromVersion === CURRENT_DATA_VERSION) {
    // 短路前顺手清掉历史失败标记：`_migration_failed` 是给"回滚后按老版本读"用的，
    // 一旦数据真的到了 CURRENT，残留标记只会误导（本次实测踩到：反复重载留下 true）。
    await clearMigrationFailedFlag(userId, dataDir);
    return { success: true, fromVersion, toVersion: CURRENT_DATA_VERSION };
  }

  if (!SUPPORTED_DATA_VERSIONS.some((version) => version === fromVersion)) {
    return {
      success: false,
      fromVersion,
      toVersion: CURRENT_DATA_VERSION,
      error: `unsupported data version ${fromVersion}; supported: ${SUPPORTED_DATA_VERSIONS.join(", ")}`,
    };
  }

  // Ensure git repo exists and snapshot before migration
  await gitService.ensureRepo(userId);
  const preMigrateCommit = await gitService.autoCommit(userId, `pre-migrate: V${fromVersion}→V${fromVersion + 1} snapshot`);

  try {
    // Sequential migration: V(n) → V(n+1) → ... → CURRENT
    let currentVersion = fromVersion;
    while (currentVersion < CURRENT_DATA_VERSION) {
      const migrator = migrators[currentVersion];
      if (!migrator) {
        throw new Error(`missing migrator for V${currentVersion}→V${currentVersion + 1}`);
      }
      if (currentVersion === 17 && fromVersion < 17) {
        // Finish V14 page binding before committing the V18 tree.
        const nodesDir = path.join(dataDir, userId, "nodes");
        if (await fse.pathExists(nodesDir)) await backfillPrimaryHtmlFileTree(nodesDir);
      }
      await migrator(userId, dataDir);
      currentVersion++;
    }

    // A history snapshot failure cannot undo a completed V18 journal transaction.
    try {
      await gitService.autoCommit(userId, `migrate: V${fromVersion}→V${CURRENT_DATA_VERSION}`);
    } catch (err) {
      logWarn("data-migrators: upgrade committed but history snapshot failed", {
        userId,
        err: err instanceof Error ? err.message : String(err),
      });
    }

    return { success: true, fromVersion, toVersion: CURRENT_DATA_VERSION };
  } catch (err) {
    // Rollback: reset to pre-migration commit
    if (err instanceof MapIsolatedError || err instanceof MapRecoveryPendingError) throw err;
    logError("data-migrators: migration failed, rolling back", {
      userId,
      fromVersion,
      toVersion: CURRENT_DATA_VERSION,
      err: err instanceof Error ? err.message : String(err),
    });

    try {
      if (fromVersion < 17) await gitService.resetToCommit(userId, preMigrateCommit.fullHash);

      // Mark migration as failed in map.json so code uses the old version's schema
      const mapPath = path.join(dataDir, userId, "map.json");
      if (await fse.pathExists(mapPath)) {
        const mapData = await fse.readJson(mapPath);
        mapData._migration_failed = true;
        await fse.writeJson(mapPath, mapData, { spaces: 2 });
      }
    } catch (resetErr) {
      logError("data-migrators: git rollback also failed", {
        userId,
        err: resetErr instanceof Error ? resetErr.message : String(resetErr),
      });
    }

    return {
      success: false,
      fromVersion,
      toVersion: CURRENT_DATA_VERSION,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Scan all user directories under dataDir and upgrade any that are behind
 * CURRENT_DATA_VERSION.
 */
/**
 * Scan all user directories under dataDir and upgrade any that are behind
 * CURRENT_DATA_VERSION. The git service is injected by the caller (breaking
 * the data-migrators → git-state runtime dependency ring).
 */
export async function upgradeAllUsers(
  dataDir: string,
  gitService: MigrationGitOps,
  userIds?: ReadonlySet<string>,
): Promise<MigrationResult[]> {
  const results: MigrationResult[] = [];

  try {
    const entries = await fse.readdir(dataDir, { withFileTypes: true });

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (userIds && !userIds.has(entry.name)) continue;
      // Check if this looks like a user directory (contains map.json)
      const mapPath = path.join(dataDir, entry.name, "map.json");
      if (!(await fse.pathExists(mapPath))) continue;

      const result = await upgradeUserData(entry.name, dataDir, gitService);
      results.push(result);
    }
  } catch (err) {
    logError("data-migrators: upgradeAllUsers failed", {
      err: err instanceof Error ? err.message : String(err),
    });
  }

  return results;
}
