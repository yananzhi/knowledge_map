import { randomUUID } from "node:crypto";
import path from "node:path";
import fse from "fs-extra";
import { applyDiskNormalization, planDiskNormalization, type NormalizationRepair } from "../concurrency/disk-normalizer.js";
import { MapIsolatedError, MapRecoveryPendingError } from "../concurrency/errors.js";
import { journalDirOf, resolveInternalPaths, toDataRelative } from "../concurrency/internal-paths.js";
import { isolateMapsForTx } from "../concurrency/isolation.js";

async function planTrashVersionStamps(dataRoot: string, dir: string): Promise<NormalizationRepair[]> {
  const repairs: NormalizationRepair[] = [];
  const entries = await fse.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const child = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      repairs.push(...await planTrashVersionStamps(dataRoot, child));
    } else if (entry.isFile() && entry.name === "node.json") {
      const raw: unknown = await fse.readJson(child);
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        if ("_version" in raw && typeof raw._version === "number" && raw._version >= 18) continue;
        repairs.push({
          file: toDataRelative(dataRoot, child),
          content: JSON.stringify({ ...raw, _version: 18 }, null, 2),
          description: "Stamp archived node V18",
        });
      }
    }
  }
  return repairs;
}

/** V18 keeps existing page paths and upgrades tree references in one recoverable transaction. */
export async function migrateV17ToV18(userId: string, dataDir: string): Promise<void> {
  const mapDir = path.join(dataDir, userId);
  const paths = resolveInternalPaths(dataDir);
  const plan = await planDiskNormalization(paths.dataRoot, mapDir, { upgradeFromV17: true });
  if (plan.status !== "repairable") {
    const detail = plan.issues.map(issue => issue.nodeId ? issue.code + " " + issue.nodeId : issue.code);
    throw new Error("V18 tree migration blocked: " + detail.join(", "));
  }

  const trashDir = path.join(mapDir, "nodes", "_trash");
  const trash = (await fse.pathExists(trashDir)) ? await planTrashVersionStamps(paths.dataRoot, trashDir) : [];
  const txId = randomUUID();
  try {
    await applyDiskNormalization(paths.dataRoot, { ...plan, repairs: [...trash, ...plan.repairs] }, {
      txId,
      label: "data-migration-v17-to-v18:" + plan.mapRel,
    });
  } catch (err) {
    if (err instanceof MapIsolatedError || err instanceof MapRecoveryPendingError) throw err;
    if (await fse.pathExists(path.join(journalDirOf(paths, txId), "DECIDED.json"))) {
      await isolateMapsForTx(paths, [mapDir], txId, "V18 migration publication needs journal recovery");
      throw new MapRecoveryPendingError("V18 migration publication needs journal recovery", { operationId: txId });
    }
    throw err;
  }
}
