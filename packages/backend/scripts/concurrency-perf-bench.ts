/**
 * Standalone performance probe for ordinary revisioned commits, exclusive
 * maintenance (batch permanent delete), and lock-wait latency.
 *
 * Usage (from packages/backend):
 *   KW_CONCURRENCY_MODE=compat node --import tsx scripts/concurrency-perf-bench.ts <out.json>
 *   KW_CONCURRENCY_MODE=domain node --import tsx scripts/concurrency-perf-bench.ts <out.json>
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import fse from "fs-extra";
import { performance } from "node:perf_hooks";
import { MapService } from "../src/services/map-service.js";

const outPath = process.argv[2];
if (!outPath) throw new Error("missing output json path");
const userId = "perf-user";
const mode = process.env.KW_CONCURRENCY_MODE ?? "domain(default)";
const dir = path.join(os.tmpdir(), `kw-conc-perf-${process.pid}-${Date.now()}`);

function percentile(values: number[], ratio: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1));
  return Number(sorted[index]!.toFixed(2));
}

function summarize(values: number[]) {
  return {
    n: values.length,
    p50: percentile(values, 0.5),
    p95: percentile(values, 0.95),
    min: Number(Math.min(...values).toFixed(2)),
    max: Number(Math.max(...values).toFixed(2)),
  };
}

async function main(): Promise<void> {
  await fse.ensureDir(dir);
  const map = new MapService(dir);
  try {
    await map.initUser(userId, [
      { id: "math", label: "数学" },
      { id: "chinese", label: "语文" },
    ]);
    const graphNodes = 100;
    for (let i = 0; i < graphNodes; i += 1) {
      await map.addNode(userId, "math", {
        id: `perf-node-${String(i).padStart(3, "0")}`,
        label: `性能节点 ${i}`,
      });
    }
    const disposable: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      const id = `perf-del-${i}`;
      await map.addNode(userId, "chinese", { id, label: `删除样本 ${i}` });
      disposable.push(id);
    }

    // 1) Ordinary revisioned commit: read + writeNode under one revisioned write.
    const ordinary: number[] = [];
    for (let i = 0; i < 30; i += 1) {
      const revision = map.getRevision(userId);
      const nodeId = `perf-node-${String(i % graphNodes).padStart(3, "0")}`;
      const start = performance.now();
      await map.withRevisionedWrite(
        userId,
        { expectedRevision: revision, holderId: "perf-commit" },
        async () => {
          const node = await map.readNode(userId, nodeId);
          node.label = `性能节点 ${i}`;
          await map.writeNode(userId, node);
        },
      );
      ordinary.push(performance.now() - start);
    }

    // 2) Exclusive maintenance: permanent-delete one fresh leaf per sample.
    const maintenance: number[] = [];
    for (const nodeId of disposable) {
      const start = performance.now();
      await map.batchPermanentDelete(userId, [nodeId], "perf-maint");
      maintenance.push(performance.now() - start);
    }

    // 3) Lock wait: holder holds 15ms, waiter measures call -> callback entry.
    const lockWaits: number[] = [];
    for (let i = 0; i < 12; i += 1) {
      let holderEntered!: () => void;
      const entered = new Promise<void>((resolve) => {
        holderEntered = resolve;
      });
      const holder = map.withWriteLock(
        userId,
        async () => {
          holderEntered();
          await new Promise((resolve) => setTimeout(resolve, 15));
        },
        "perf-holder",
      );
      await entered;
      const start = performance.now();
      await map.withWriteLock(userId, async () => {
        lockWaits.push(performance.now() - start);
      }, "perf-waiter");
      await holder;
    }

    const result = {
      mode: process.env.KW_CONCURRENCY_MODE ?? null,
      graphNodes: graphNodes + 3,
      ordinaryCommit: summarize(ordinary),
      exclusiveMaintenance: summarize(maintenance),
      lockWait: summarize(lockWaits),
    };
    fs.writeFileSync(outPath, `${JSON.stringify(result, null, 2)}\n`, "utf-8");
  } finally {
    await fse.remove(dir).catch(() => undefined);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
