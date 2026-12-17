import fse from "fs-extra";
import path from "node:path";

/**
 * V2 Migration Script: Migrate legacy pages/ data to Page=Node model.
 *
 * For each node directory:
 * 1. If pages/ subdirectory exists, pick the latest HTML and move to root
 * 2. If root already has HTML, keep the most recently modified one
 * 3. Delete pages/ subdirectory and pages.json
 *
 * Usage:
 *   npx tsx src/scripts/migrate-v2.ts [dataDir] [--dry-run]
 *
 * Examples:
 *   npx tsx src/scripts/migrate-v2.ts ./data --dry-run
 *   npx tsx src/scripts/migrate-v2.ts ./data
 */

const DRY_RUN = process.argv.includes("--dry-run");
const dataDir = process.argv.find(a => !a.startsWith("--") && a !== process.argv[0] && a !== process.argv[1]) || "./data";

interface PagesJsonEntry {
  file: string;
  title: string;
  type: string;
  created_at: string;
}

interface MigrationAction {
  type: "promote" | "keep_root" | "delete_pages_dir" | "delete_pages_json" | "delete_extra_root_html";
  detail: string;
}

async function migrateNodeDir(nodeDir: string, nodeId: string): Promise<MigrationAction[]> {
  const actions: MigrationAction[] = [];

  // Collect root-level HTML files
  let rootFiles: string[] = [];
  try {
    rootFiles = await fse.readdir(nodeDir);
  } catch {
    return actions;
  }
  const rootHtmlFiles = rootFiles.filter(f => f.endsWith(".html"));

  // Check for pages/ subdirectory
  const pagesDir = path.join(nodeDir, "pages");
  const hasPagesDir = await fse.pathExists(pagesDir);
  let pagesHtmlFiles: string[] = [];
  if (hasPagesDir) {
    try {
      pagesHtmlFiles = (await fse.readdir(pagesDir)).filter(f => f.endsWith(".html"));
    } catch {
      // ignore
    }
  }

  // Check for pages.json
  const pagesJsonPath = path.join(nodeDir, "pages.json");
  const hasPagesJson = await fse.pathExists(pagesJsonPath);

  // If no legacy data and exactly one root HTML, nothing to do
  if (!hasPagesDir && !hasPagesJson && rootHtmlFiles.length <= 1) {
    return actions;
  }

  // Determine which HTML file to keep
  let htmlToKeep: string | null = null; // filename (no path prefix)
  let htmlToKeepIsFromPages = false;

  if (hasPagesDir && pagesHtmlFiles.length > 0) {
    // Try to use the last entry in pages.json as the canonical HTML to promote
    if (hasPagesJson) {
      try {
        const pagesJson: PagesJsonEntry[] = await fse.readJson(pagesJsonPath);
        if (pagesJson.length > 0) {
          const lastEntry = pagesJson[pagesJson.length - 1];
          if (pagesHtmlFiles.includes(lastEntry.file)) {
            htmlToKeep = lastEntry.file;
            htmlToKeepIsFromPages = true;
          }
        }
      } catch {
        // Fall through to mtime selection
      }
    }

    // If no pages.json or entry not found, use the most recently modified file
    if (!htmlToKeep) {
      let latestMtime = new Date(0);
      for (const f of pagesHtmlFiles) {
        const stat = await fse.stat(path.join(pagesDir, f));
        if (stat.mtime > latestMtime) {
          latestMtime = stat.mtime;
          htmlToKeep = f;
          htmlToKeepIsFromPages = true;
        }
      }
    }
  }

  // Compare with root-level HTML files
  if (rootHtmlFiles.length > 0) {
    if (htmlToKeep && htmlToKeepIsFromPages) {
      // Compare mtimes: root HTML vs pages HTML to promote
      const pagesMtime = (await fse.stat(path.join(pagesDir, htmlToKeep!))).mtime;
      let latestRootMtime = new Date(0);
      let latestRootFile = "";
      for (const f of rootHtmlFiles) {
        const stat = await fse.stat(path.join(nodeDir, f));
        if (stat.mtime > latestRootMtime) {
          latestRootMtime = stat.mtime;
          latestRootFile = f;
        }
      }
      if (latestRootMtime >= pagesMtime) {
        // Root is newer or same, keep root, don't promote pages
        htmlToKeep = latestRootFile;
        htmlToKeepIsFromPages = false;
      }
    } else if (!htmlToKeep) {
      // No pages HTML, keep the most recently modified root HTML
      let latestMtime = new Date(0);
      for (const f of rootHtmlFiles) {
        const stat = await fse.stat(path.join(nodeDir, f));
        if (stat.mtime > latestMtime) {
          latestMtime = stat.mtime;
          htmlToKeep = f;
        }
      }
    }
  }

  // Execute actions
  if (htmlToKeep && htmlToKeepIsFromPages) {
    const srcPath = path.join(pagesDir, htmlToKeep);
    const destPath = path.join(nodeDir, htmlToKeep);
    actions.push({ type: "promote", detail: `Promote pages/${htmlToKeep} → root` });
    if (!DRY_RUN) {
      await fse.copy(srcPath, destPath, { overwrite: true });
    }
  }

  // Delete extra root HTML files
  if (rootHtmlFiles.length > 1 || (htmlToKeep && rootHtmlFiles.some(f => f !== htmlToKeep && !htmlToKeepIsFromPages))) {
    for (const f of rootHtmlFiles) {
      if (f !== htmlToKeep) {
        actions.push({ type: "delete_extra_root_html", detail: `Delete root/${f}` });
        if (!DRY_RUN) {
          await fse.remove(path.join(nodeDir, f));
        }
      }
    }
  }
  // Also delete root HTML that was kept but will be overwritten by promoted pages HTML
  if (htmlToKeepIsFromPages && rootHtmlFiles.length > 0) {
    for (const f of rootHtmlFiles) {
      if (f !== htmlToKeep) {
        actions.push({ type: "delete_extra_root_html", detail: `Delete root/${f}` });
        if (!DRY_RUN) {
          await fse.remove(path.join(nodeDir, f));
        }
      }
    }
  }

  // Delete pages/ directory
  if (hasPagesDir) {
    actions.push({ type: "delete_pages_dir", detail: `Delete pages/ (${pagesHtmlFiles.length} HTML files)` });
    if (!DRY_RUN) {
      await fse.remove(pagesDir);
    }
  }

  // Delete pages.json
  if (hasPagesJson) {
    actions.push({ type: "delete_pages_json", detail: "Delete pages.json" });
    if (!DRY_RUN) {
      await fse.remove(pagesJsonPath);
    }
  }

  return actions;
}

async function main() {
  console.log(`V2 Migration Script`);
  console.log(`Data directory: ${dataDir}`);
  console.log(`Mode: ${DRY_RUN ? "DRY RUN (no changes)" : "LIVE"}`);
  console.log("---");

  // Find all user directories
  let userDirs: string[] = [];
  try {
    const entries = await fse.readdir(dataDir);
    for (const entry of entries) {
      const fullPath = path.join(dataDir, entry);
      if ((await fse.stat(fullPath)).isDirectory() && await fse.pathExists(path.join(fullPath, "map.json"))) {
        userDirs.push(entry);
      }
    }
  } catch (err) {
    console.error(`Failed to read data directory: ${err}`);
    process.exit(1);
  }

  if (userDirs.length === 0) {
    console.log("No user directories found.");
    return;
  }

  let totalActions = 0;

  for (const userId of userDirs) {
    const nodesDir = path.join(dataDir, userId, "nodes");
    if (!(await fse.pathExists(nodesDir))) continue;

    const nodeEntries = await fse.readdir(nodesDir);
    for (const nodeId of nodeEntries) {
      if (nodeId.startsWith("_")) continue; // Skip system files
      const nodeDir = path.join(nodesDir, nodeId);
      if (!(await fse.stat(nodeDir)).isDirectory()) continue;

      const actions = await migrateNodeDir(nodeDir, nodeId);
      if (actions.length > 0) {
        console.log(`[${userId}/${nodeId}]`);
        for (const action of actions) {
          console.log(`  ${action.type}: ${action.detail}`);
          totalActions++;
        }
      }
    }
  }

  console.log("---");
  if (DRY_RUN) {
    console.log(`Dry run complete. ${totalActions} actions would be taken.`);
  } else {
    console.log(`Migration complete. ${totalActions} actions taken.`);
  }
}

main().catch(err => {
  console.error(`Migration failed: ${err}`);
  process.exit(1);
});
