/**
 * Seed data initialization service.
 *
 * On first run (when no map.json exists for a user), copies pre-built
 * example data (map structure, HTML pages, chat sessions) from a seed
 * directory into the user's data directory. This gives new users an
 * immediate demo of the app's capabilities instead of 6 empty subject nodes.
 *
 * Both Electron (desktop) and Server (standalone) modes use this service.
 * The seed directory is resolved by `resolveSeedDir()` which checks:
 *   1. SEED_DATA_DIR env var (Docker / custom deployments)
 *   2. resources/seed/ (packaged Electron app)
 *   3. packages/backend/seed/ (dev mode)
 *
 * Seed data lives OUTSIDE the runtime data directory (`data/`) on purpose: the
 * whole `data/` tree is gitignored so that cleaning runtime data can never
 * delete the seed (it used to sit at `data/seed/` and got wiped that way).
 */

import fse from "fs-extra";
import path from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import { CURRENT_CONFIG_VERSION, UserConnectionConfigSchema } from "@knowledge-world/shared";
import { logInfo, logWarn } from "./logger.js";

/**
 * Resolve the language-specific seed directory.
 *
 * Looks for <baseSeedDir>/<language>/map.json first, then falls back to
 * zh-CN, then to the base seed directory itself (for backwards compatibility
 * with flat seed layouts).
 *
 * @returns Absolute path to the language-specific seed directory
 */
export function resolveLanguageSeedDir(baseSeedDir: string, language: string = "zh-CN"): string {
  if (!baseSeedDir) return "";

  // 1. Try the requested language
  const langDir = path.join(baseSeedDir, language);
  if (fse.pathExistsSync(path.join(langDir, "map.json"))) {
    return langDir;
  }

  // 2. Fall back to zh-CN
  if (language !== "zh-CN") {
    const zhCnDir = path.join(baseSeedDir, "zh-CN");
    if (fse.pathExistsSync(path.join(zhCnDir, "map.json"))) {
      return zhCnDir;
    }
  }

  // 3. Fall back to base seed directory (flat layout, backwards compat)
  if (fse.pathExistsSync(path.join(baseSeedDir, "map.json"))) {
    return baseSeedDir;
  }

  return "";
}

/**
 * Initialize a new user's data directory from seed data.
 *
 * Only runs when map.json does not exist for the user — this is the
 * "first run" detection. Existing data is never overwritten.
 *
 * @param language - User's language for seed data selection (default: "zh-CN")
 * @returns true if seeding was performed, false if skipped
 */
export function initSeedData(
  userId: string,
  dataDir: string,
  seedDir: string,
  language: string = "zh-CN",
): Promise<boolean> {
  return copySeedData(userId, dataDir, seedDir, language);
}

async function copySeedData(
  userId: string,
  dataDir: string,
  seedDir: string,
  language: string,
  preserveConfig = false,
): Promise<boolean> {
  const userDir = path.join(dataDir, userId);
  const mapPath = path.join(userDir, "map.json");

  // Only seed if no data exists yet
  if (await fse.pathExists(mapPath)) {
    return false;
  }

  // Resolve language-specific seed directory
  const langSeedDir = resolveLanguageSeedDir(seedDir, language);

  // Verify seed data exists
  if (!langSeedDir || !(await fse.pathExists(path.join(langSeedDir, "map.json")))) {
    logWarn("seed-service: seed data not found, skipping", { seedDir, language });
    return false;
  }

  logInfo("seed-service: initializing user data from seed", { userId, seedDir: langSeedDir, language });

  const configPath = path.join(userDir, "config.json");
  // Keep the existing settings file in place during a language re-seed.
  await fse.ensureDir(userDir);
  await fse.copy(langSeedDir, userDir, {
    overwrite: false,
    filter: (_source, destination) => destination !== configPath,
  });

  if (!preserveConfig || !(await fse.pathExists(configPath))) {
    const cleanConfig = UserConnectionConfigSchema.parse({
      _version: CURRENT_CONFIG_VERSION,
      privacyPolicyAccepted: true,
    });
    await fse.writeJson(configPath, cleanConfig, { spaces: 2 });
  }

  // Initialize special files that seed data may not include
  const nodesDir = path.join(userDir, "nodes");
  if (await fse.pathExists(nodesDir)) {
    if (!(await fse.pathExists(path.join(nodesDir, "_trash.json")))) {
      await fse.writeJson(path.join(nodesDir, "_trash.json"), { entries: [] }, { spaces: 2 });
    }
    if (!(await fse.pathExists(path.join(nodesDir, "_inbox.json")))) {
      await fse.writeJson(path.join(nodesDir, "_inbox.json"), { entries: [] }, { spaces: 2 });
    }
    if (!(await fse.pathExists(path.join(nodesDir, "_orphan.json")))) {
      await fse.writeJson(path.join(nodesDir, "_orphan.json"), { entries: [] }, { spaces: 2 });
    }
  }

  logInfo("seed-service: seed data initialized successfully", { userId });
  return true;
}

/** Languages that ship with seed data. */
const SEED_LANGUAGES = ["zh-CN", "zh-TW", "en-US"] as const;
type SeedLanguage = (typeof SEED_LANGUAGES)[number];

/**
 * Compute a stable SHA-256 hash of a JSON file's contents.
 *
 * Recursively sorts object keys so that semantically identical maps hash
 * equally regardless of key order or whitespace. Returns empty string if the
 * file does not exist or is unreadable.
 */
async function hashJsonFile(filePath: string): Promise<string> {
  try {
    const data = await fse.readJson(filePath);
    const stable = stableStringify(data);
    return crypto.createHash("sha256").update(stable).digest("hex");
  } catch {
    return "";
  }
}

/** Recursively sort object keys, then serialize — produces a key-order-stable JSON string. */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return "[" + value.map(stableStringify).join(",") + "]";
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    return "{" + keys.map((k) => JSON.stringify(k) + ":" + stableStringify(obj[k])).join(",") + "}";
  }
  return JSON.stringify(value);
}

export interface ReSeedResult {
  reseeded: boolean;
  reason: string;
}

/**
 * Re-seed a user's data directory with seed data for the requested language.
 *
 * Used when the user switches UI language in Settings: if the user has not yet
 * edited the knowledge map (their map.json still byte-matches one of the three
 * language seed maps), the seed data is replaced with the target language's
 * seed so example nodes / guidance appear in the chosen language.
 *
 * Safety:
 * - The user's map.json is compared (by content hash) against ALL three
 *   language seed maps. Only if it matches at least one is re-seed allowed —
 *   this means the map is still the pristine seed copy, not user-authored.
 * - On re-seed, only `nodes/`, `chat-sessions/`, `map.json` are removed and
 *   re-copied. `config.json` (LLM keys, language, privacyPolicyAccepted),
 *   `traces/`, `raw-logs/` are preserved.
 * - If the target language has no seed directory (resolveLanguageSeedDir would
 *   fall back to zh-CN), re-seed is refused — silently switching to the
 *   fallback language would surprise the user.
 *
 * @returns { reseeded, reason } describing what happened.
 */
export async function reSeedForLanguage(
  userId: string,
  dataDir: string,
  seedDir: string,
  language: string,
): Promise<ReSeedResult> {
  const userMapPath = path.join(dataDir, userId, "map.json");

  // 1. User must have a map.json to compare against
  const userHash = await hashJsonFile(userMapPath);
  if (!userHash) {
    return { reseeded: false, reason: "user map.json not found" };
  }

  // 2. Compute hashes of all three language seed maps
  const seedHashes = await Promise.all(
    SEED_LANGUAGES.map(async (lang) => {
      const dir = path.join(seedDir, lang);
      const hash = await hashJsonFile(path.join(dir, "map.json"));
      return { lang, dir, hash };
    }),
  );

  // 3. Unedited check: user map must match at least one language seed map
  const matchesInitialSeed = seedHashes.some((s) => s.hash && s.hash === userHash);
  if (!matchesInitialSeed) {
    return { reseeded: false, reason: "map modified by user" };
  }

  // 4. Target language seed must exist (refuse silent fallback)
  const targetDir = path.join(seedDir, language);
  if (!(await fse.pathExists(path.join(targetDir, "map.json")))) {
    return { reseeded: false, reason: `target language seed missing: ${language}` };
  }

  const userDir = path.join(dataDir, userId);
  logInfo("seed-service: re-seeding user data for language", { userId, language });

  // 5. Remove only seed-derived data; preserve settings, traces and raw logs.
  await fse.remove(path.join(userDir, "nodes"));
  await fse.remove(path.join(userDir, "chat-sessions"));
  await fse.remove(path.join(userDir, "map.json"));

  // 6. Re-copy the target language seed while keeping existing settings.
  const seeded = await copySeedData(userId, dataDir, seedDir, language, true);
  if (!seeded) {
    return { reseeded: false, reason: "initSeedData skipped after wipe" };
  }

  logInfo("seed-service: re-seed completed for language", { userId, language });
  return { reseeded: true, reason: `re-seeded to ${language}` };
}

/**
 * Resolve the seed data directory path based on runtime context.
 *
 * Resolution order:
 * 1. SEED_DATA_DIR environment variable (for Docker / custom deployments)
 * 2. <module dir>/../seed (packaged app: resources/backend/backend.js → resources/seed/;
 *    dev bundle: packages/backend/dist/backend.cjs → packages/backend/seed/)
 * 3. <module dir>/../../seed (dev mode: src/services/ or dist/services/ → packages/backend/seed/)
 * 4. <module dir>/../../../packages/backend/seed (tsx dev mode where the module dir is src/)
 *
 * @returns Absolute path to seed directory, or empty string if not found
 */
export function resolveSeedDir(): string {
  // 1. Explicit environment variable
  if (process.env.SEED_DATA_DIR) {
    return process.env.SEED_DATA_DIR;
  }

  const dir = path.dirname(fileURLToPath(import.meta.url));

  // 2. Packaged Electron app: resources/backend/backend.js → resources/seed/
  //    (dev bundle: packages/backend/dist/backend.cjs → packages/backend/seed/)
  const packagedSeedDir = path.resolve(dir, "../seed");
  if (fse.pathExistsSync(path.join(packagedSeedDir, "map.json"))) {
    return packagedSeedDir;
  }

  // 3. Dev mode: dist/services/ or src/services/ → ../../seed/ = packages/backend/seed/
  const devSeedDir = path.resolve(dir, "../../seed");
  if (fse.pathExistsSync(path.join(devSeedDir, "map.json"))) {
    return devSeedDir;
  }

  // 4. Monorepo root fallback (for tsx dev mode where __dirname is src/)
  const monorepoSeedDir = path.resolve(dir, "../../../packages/backend/seed");
  if (fse.pathExistsSync(path.join(monorepoSeedDir, "map.json"))) {
    return monorepoSeedDir;
  }

  // No seed data available — backend fallback (initUser) will create empty map
  return "";
}
