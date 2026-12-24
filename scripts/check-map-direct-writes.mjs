#!/usr/bin/env node
/**
 * Stage-4 direct-write audit guard.
 *
 * Scans backend production sources for direct filesystem writes whose local
 * context targets map/node persisted artifacts (map.json, node.json,
 * mastery.json, trash/orphan/inbox indexes, node directories). Only audited
 * central modules (MapService, concurrency journal/recovery, startup
 * migrations, Git gate, transfer staging, V1 publish/preview) are allowlisted.
 * Any new direct map/node write outside those modules fails the guard.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_BACKEND_SRC = path.resolve(SCRIPT_DIR, "..", "packages", "backend", "src");

/** Central modules allowed to perform low-level map/node writes. */
export const ALLOWED_DIRECT_WRITE_FILES = new Set([
  // Central coordinator / journal / recovery / normalization.
  "services/map-service.ts",
  "services/concurrency/journal.ts",
  "services/concurrency/journal-model.ts",
  "services/concurrency/fs-atomic.ts",
  "services/concurrency/recovery.ts",
  "services/concurrency/process-ownership.ts",
  "services/concurrency/disk-normalizer.ts",
  "services/concurrency/startup.ts",
  "services/concurrency/testing/tx-scenario.ts",
  // Startup-only data maintenance / migrations / seeding.
  "services/data-migrators.ts",
  "services/migration/upgrade-node-type-v19.ts",
  "services/seed-service.ts",
  // Knowledge-map layout/publish/preview/snapshot maintenance.
  "services/knowledge-maps/layout-migration.ts",
  "services/knowledge-maps/publish-service.ts",
  "services/knowledge-maps/preview-service.ts",
  "services/knowledge-maps/snapshot-service.ts",
  "services/knowledge-maps/legacy-import.ts",
  "services/knowledge-maps/catalog-service.ts",
  "services/knowledge-maps/operation-service.ts",
  // Git gate / whole-map revert bookkeeping.
  "services/git-state-service.ts",
  // Transfer/clone staging and copy materialization.
  "services/map-transfer/transfer-service.ts",
  "services/map/node-delete-operation.ts",
  "services/map/link-delete.ts",
  // New-map creation writes initial map.json inside its own staging dir before
  // commitPublish (never a live map directory).
  "routes/map-management.ts",
  // Note body/assets live under the node dir but are serialized by
  // NoteService.withMapLock (MapService.withWriteLockTimed) with its own
  // pending-operation recovery store.
  "services/notes/note-store.ts",
  "services/notes/note-assets.ts",
  // Explicit legacy migration script.
  "scripts/migrate-v2.ts",
]);

const DIRECT_WRITE_RE =
  /\b(?:fse|fs|fsPromises)\.(?:writeFile|writeJson|outputJson|ensureDir|ensureFile|remove|move|rename|mkdir|cp|copy|unlink)\s*\(|writeFileDurable\s*\(|atomicRename\s*\(/;

const MAP_TARGET_RE =
  /map\.json|node\.json|mastery\.json|_trash\.json|_orphan\.json|_inbox\.json|_trash|nodesDir|nodeDir|mapPath|nodePath|trashDir|_validation\.json|_plan\.json/;

const SKIP_DIRS = new Set(["test-cases", "test-real", "testing", "node_modules", "dist", "dist-bundle"]);

function walkProductionFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkProductionFiles(full, out);
    } else if (/\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

/**
 * @param {string} [srcRoot]
 * @returns {Array<{ file: string; line: number; code: string; context: string }>}
 */
export function findMapDirectWrites(srcRoot = DEFAULT_BACKEND_SRC) {
  const findings = [];
  for (const full of walkProductionFiles(srcRoot)) {
    const rel = path.relative(srcRoot, full).split(path.sep).join("/");
    if (ALLOWED_DIRECT_WRITE_FILES.has(rel)) continue;
    const lines = fs.readFileSync(full, "utf-8").split(/\r?\n/);
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index];
      const trimmed = line.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("*")) continue;
      if (!DIRECT_WRITE_RE.test(line)) continue;
      const context = lines.slice(Math.max(0, index - 3), index + 1).join(" ");
      if (!MAP_TARGET_RE.test(context)) continue;
      findings.push({ file: rel, line: index + 1, code: trimmed.slice(0, 160), context });
    }
  }
  return findings;
}

export function assertNoDirectMapWrites(srcRoot = DEFAULT_BACKEND_SRC) {
  const findings = findMapDirectWrites(srcRoot);
  if (findings.length === 0) return;
  const detail = findings
    .map((f) => `  ${f.file}:${f.line}: ${f.code}`)
    .join("\n");
  throw new Error(
    `Direct map/node writes outside audited modules (migrate to MapService/coordinator or add a reviewed allowlist entry):\n${detail}`,
  );
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const findings = findMapDirectWrites();
  if (findings.length === 0) {
    console.log("[direct-write-audit] OK: no unaudited direct map/node writes");
  } else {
    console.error(`[direct-write-audit] FOUND ${findings.length} unaudited direct write site(s):`);
    for (const f of findings) console.error(`  ${f.file}:${f.line}: ${f.code}`);
    process.exit(1);
  }
}
