/**
 * Shared crash-test scenario: parent seeds the map files and computes the
 * expected final tree; child processes run the same transaction with a
 * crash-injection hook.
 */
import fs from "node:fs";
import fse from "fs-extra";
import path from "node:path";
import { runFileTransaction, type TransactionHooks } from "../journal.js";

export type CrashScenario = "write" | "delete";

export const CRASH_POINTS = [
  "afterPrepare",
  "beforeDecide",
  "afterDecide",
  "beforeStep:0",
  "afterStep:0",
  "beforeStep:1",
  "afterStep:1",
  "afterStep:2",
  "afterAllSteps",
  "afterDone",
] as const;

export function scenarioMapDir(root: string): string {
  return path.join(root, "u1");
}

export function scenarioContents(scenario: CrashScenario): {
  writes: Record<string, string>;
  deletes: string[];
} {
  const newMap = JSON.stringify(
    {
      id: "root",
      label: "知识地图",
      children: [{ id: "node-a", label: "新节点", ref: "nodes/node-a/node.json" }],
      _version: 17,
    },
    null,
    2,
  );
  if (scenario === "write") {
    return {
      writes: {
        "map.json": newMap,
        "nodes/node-a/node.json": JSON.stringify(
          {
            id: "node-a",
            label: "新节点",
            children: [],
            relations: [],
            node_type: "knowledge",
            status: "unvisited",
            _version: 17,
          },
          null,
          2,
        ),
        "nodes/node-a/mastery.json": JSON.stringify({ _version: 17, mastery: null }, null, 2),
      },
      deletes: [],
    };
  }
  return {
    writes: {
      "map.json": newMap,
    },
    deletes: ["nodes/old/node.json", "nodes/old/mastery.json"],
  };
}

export async function seedScenario(root: string, scenario: CrashScenario): Promise<void> {
  const mapDir = scenarioMapDir(root);
  await fse.ensureDir(path.join(mapDir, "nodes", "node-a"));
  await fse.ensureDir(path.join(mapDir, "nodes", "old"));
  await fse.writeFile(
    path.join(mapDir, "map.json"),
    JSON.stringify({ id: "root", label: "旧地图", children: [], _version: 17 }, null, 2),
  );
  await fse.writeFile(
    path.join(mapDir, "nodes", "node-a", "node.json"),
    JSON.stringify({ id: "node-a", label: "旧节点", _version: 17 }, null, 2),
  );
  await fse.writeFile(
    path.join(mapDir, "nodes", "node-a", "mastery.json"),
    JSON.stringify({ _version: 17, mastery: "旧" }, null, 2),
  );
  if (scenario === "delete") {
    await fse.writeFile(
      path.join(mapDir, "nodes", "old", "node.json"),
      JSON.stringify({ id: "old", label: "待删", _version: 17 }, null, 2),
    );
    await fse.writeFile(
      path.join(mapDir, "nodes", "old", "mastery.json"),
      JSON.stringify({ _version: 17, mastery: null }, null, 2),
    );
  }
}

export function crashHooks(crashAt: string, onReach: () => Promise<never> | never): TransactionHooks {
  const maybe = async (name: string): Promise<void> => {
    if (crashAt === name) await onReach();
  };
  return {
    afterPrepare: () => maybe("afterPrepare"),
    beforeDecide: () => maybe("beforeDecide"),
    afterDecide: () => maybe("afterDecide"),
    beforeStep: (index) => maybe(`beforeStep:${index}`),
    afterStep: (index) => maybe(`afterStep:${index}`),
    afterAllSteps: () => maybe("afterAllSteps"),
    afterDone: () => maybe("afterDone"),
  };
}

export async function runScenarioTransaction(
  root: string,
  scenario: CrashScenario,
  crashAt: string | null,
): Promise<void> {
  const mapDir = scenarioMapDir(root);
  const contents = scenarioContents(scenario);
  await runFileTransaction({
    dataDir: root,
    mapDirs: [mapDir],
    gateMode: "exclusive",
    label: `crash-scenario:${scenario}`,
    hooks: crashAt
      ? crashHooks(crashAt, () => {
          // Hard crash: no cleanup/release path runs (SIGKILL equivalent).
          fs.writeSync(1, `AT ${crashAt}\n`);
          process.kill(process.pid, "SIGKILL");
          return new Promise<never>(() => undefined);
        })
      : undefined,
    prepare: async (builder) => {
      for (const [rel, content] of Object.entries(contents.writes)) {
        await builder.write(path.join(mapDir, rel), content);
      }
      for (const rel of contents.deletes) {
        await builder.delete(path.join(mapDir, rel));
      }
    },
  });
}

export async function expectedFiles(scenario: CrashScenario): Promise<Record<string, string>> {
  const contents = scenarioContents(scenario);
  // Build expected final relative->content map from the seed + writes - deletes.
  const seed: Record<string, string> = {
    "map.json": JSON.stringify({ id: "root", label: "旧地图", children: [], _version: 17 }, null, 2),
    "nodes/node-a/node.json": JSON.stringify({ id: "node-a", label: "旧节点", _version: 17 }, null, 2),
    "nodes/node-a/mastery.json": JSON.stringify({ _version: 17, mastery: "旧" }, null, 2),
    ...(scenario === "delete"
      ? {
          "nodes/old/node.json": JSON.stringify({ id: "old", label: "待删", _version: 17 }, null, 2),
          "nodes/old/mastery.json": JSON.stringify({ _version: 17, mastery: null }, null, 2),
        }
      : {}),
  };
  for (const [rel, content] of Object.entries(contents.writes)) seed[rel] = content;
  for (const rel of contents.deletes) delete seed[rel];
  return seed;
}
