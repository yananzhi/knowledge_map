import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fse from "fs-extra";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { removeDirWithRetry } from "../../_test-utils.js";
import { runFileTransaction } from "./journal.js";
import { recoverConcurrencyState } from "./recovery.js";
import { resolveInternalPaths } from "./internal-paths.js";
import { MapIsolatedError, RecoveryUnresolvedError } from "./errors.js";
import { Gate } from "./testing/barriers.js";
import {
  CRASH_POINTS,
  expectedFiles,
  scenarioMapDir,
  seedScenario,
  type CrashScenario,
} from "./testing/tx-scenario.js";
import { getMapRevision, resetAllMapRuntimeStatesForTests } from "./runtime-state.js";

const WORKER = fileURLToPath(new URL("./testing/tx-crash-worker.ts", import.meta.url));

async function listFiles(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (current: string, relBase: string): Promise<void> => {
    const entries = await fse.readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const abs = path.join(current, entry.name);
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(abs, rel);
      else if (entry.isFile()) out[rel] = await fse.readFile(abs, "utf-8");
    }
  };
  await walk(dir, "");
  return out;
}

function runWorker(
  root: string,
  crashPoint: string,
  scenario: CrashScenario,
): Promise<{ stdout: string; stderr: string; code: number | null; signal: string | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--import", "tsx", WORKER, root, crashPoint, scenario],
      {
        cwd: process.cwd(),
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, CODEBUDDY_SAFE_DELETE_ENABLED: "0" },
      },
    );
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`crash worker timed out at ${crashPoint}/${scenario}`));
    }, 20_000);
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf-8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf-8");
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code, signal });
    });
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function assertInternalClean(root: string): Promise<void> {
  const paths = resolveInternalPaths(root);
  const journals = await fse.readdir(paths.journalRoot).catch(() => [] as string[]);
  const staging = await fse.readdir(paths.stagingRoot).catch(() => [] as string[]);
  assert.deepEqual(journals, [], `journal leftovers: ${journals.join(",")}`);
  assert.deepEqual(staging, [], `staging leftovers: ${staging.join(",")}`);
}

describe("T09 journal crash recovery", () => {
  let root: string;

  beforeEach(async () => {
    root = await fse.mkdtemp(path.join(os.tmpdir(), "kw-journal-test-"));
    resetAllMapRuntimeStatesForTests();
  });

  afterEach(async () => {
    await removeDirWithRetry(root);
  });

  for (const scenario of ["write", "delete"] as const) {
    for (const crashPoint of CRASH_POINTS) {
      it(`recovers ${scenario} transaction crashed at ${crashPoint}`, async () => {
        await seedScenario(root, scenario);
        const beforeFiles = await listFiles(scenarioMapDir(root));
        const result = await runWorker(root, crashPoint, scenario);
        assert.ok(
          result.stdout.includes(`AT ${crashPoint}`),
          `worker did not reach ${crashPoint}: stdout=${result.stdout} stderr=${result.stderr}`,
        );
        assert.notEqual(result.code, 0);

        const preRecoveryFiles = await listFiles(scenarioMapDir(root));
        if (crashPoint === "afterPrepare" || crashPoint === "beforeDecide") {
          assert.deepEqual(preRecoveryFiles, beforeFiles, "nothing visible may be written before DECIDED");
        }

        const summary = await recoverConcurrencyState(root);
        const afterFiles = await listFiles(scenarioMapDir(root));
        const expected = await expectedFiles(scenario);

        if (crashPoint === "afterPrepare") {
          // Crash before internal staging/journal exists: nothing to roll back.
          assert.equal(summary.rolledForward.length, 0);
          assert.equal(summary.failed.length, 0);
          assert.deepEqual(afterFiles, beforeFiles);
        } else if (crashPoint === "beforeDecide") {
          assert.equal(summary.rolledBack.length, 1);
          assert.equal(summary.rolledForward.length, 0);
          assert.deepEqual(afterFiles, beforeFiles);
        } else if (crashPoint === "afterDone") {
          assert.equal(summary.cleanedDone.length, 1);
          assert.equal(summary.rolledForward.length, 0);
          assert.deepEqual(afterFiles, expected);
        } else {
          assert.equal(summary.rolledForward.length, 1, JSON.stringify(summary));
          assert.equal(summary.failed.length, 0, JSON.stringify(summary));
          assert.deepEqual(afterFiles, expected);
        }
        assert.deepEqual(summary.isolatedMaps, []);
        await assertInternalClean(root);

        // Recovery is idempotent: second startup pass changes nothing.
        const second = await recoverConcurrencyState(root);
        assert.deepEqual(second.rolledForward, []);
        assert.deepEqual(second.rolledBack, []);
        assert.deepEqual(second.failed, []);
        assert.deepEqual(await listFiles(scenarioMapDir(root)), afterFiles);
        await assertInternalClean(root);
      });
    }
  }

  it("isolates affected maps when a decided transaction lost its payload; other maps continue", async () => {
    await seedScenario(root, "write");
    const result = await runWorker(root, "afterDecide", "write");
    assert.ok(result.stdout.includes("AT afterDecide"), result.stderr);
    const paths = resolveInternalPaths(root);
    const journals = await fse.readdir(paths.journalRoot);
    assert.equal(journals.length, 1);
    const txId = journals[0]!;
    await fse.remove(path.join(paths.stagingRoot, txId, "payload", "0"));

    const summary = await recoverConcurrencyState(root);
    assert.equal(summary.failed.length, 1);
    assert.ok(summary.isolatedMaps.includes("u1"));
    // The failed transaction's files were not partially applied by isolation.
    assert.deepEqual(await listFiles(scenarioMapDir(root)), await seedExpectedBefore("write"));

    // Unrelated map still works.
    const otherMap = path.join(root, "u2");
    await fse.ensureDir(otherMap);
    const ok = await runFileTransaction({
      dataDir: root,
      mapDirs: [otherMap],
      prepare: async (builder) => {
        await builder.write(path.join(otherMap, "map.json"), '{"ok":true}');
      },
    });
    assert.equal(ok.committed, true);

    // Isolated map rejects new transactions.
    await assert.rejects(
      () =>
        runFileTransaction({
          dataDir: root,
          mapDirs: [scenarioMapDir(root)],
          prepare: async (builder) => {
            await builder.write(path.join(scenarioMapDir(root), "map.json"), "{}");
          },
        }),
      (err: unknown) => err instanceof MapIsolatedError,
    );
    // Second recovery keeps the isolation and the journal for retry/operator action.
    const second = await recoverConcurrencyState(root);
    assert.equal(second.failed.length, 1);
    assert.ok(second.isolatedMaps.includes("u1"));
  });

  it("isolates maps on a third-state target without overwriting it", async () => {
    await seedScenario(root, "write");
    const result = await runWorker(root, "afterDecide", "write");
    assert.ok(result.stdout.includes("AT afterDecide"), result.stderr);
    const thirdPath = path.join(scenarioMapDir(root), "nodes", "node-a", "node.json");
    await fse.writeFile(thirdPath, '{"third":true}');
    const summary = await recoverConcurrencyState(root);
    assert.equal(summary.failed.length, 1);
    assert.ok(summary.isolatedMaps.includes("u1"));
    assert.equal(await fse.readFile(thirdPath, "utf-8"), '{"third":true}');
  });

  it("refuses startup when a DECIDED journal manifest is corrupt (scope unknown)", async () => {
    await seedScenario(root, "write");
    const result = await runWorker(root, "afterDecide", "write");
    assert.ok(result.stdout.includes("AT afterDecide"), result.stderr);
    const paths = resolveInternalPaths(root);
    const [txId] = await fse.readdir(paths.journalRoot);
    await fse.writeFile(path.join(paths.journalRoot, txId!, "manifest.json"), "{not json");
    await assert.rejects(() => recoverConcurrencyState(root), (err: unknown) => err instanceof RecoveryUnresolvedError);
  });

  it("no-op and failed preparations bump no revision and leave no internal files", async () => {
    await seedScenario(root, "write");
    const mapDir = scenarioMapDir(root);
    const revisionBefore = getMapRevision(mapDir);

    const noop = await runFileTransaction({
      dataDir: root,
      mapDirs: [mapDir],
      prepare: async (builder) => {
        await builder.write(path.join(mapDir, "map.json"), await fse.readFile(path.join(mapDir, "map.json"), "utf-8"));
      },
    });
    assert.equal(noop.changed, false);
    assert.equal(noop.committed, false);
    assert.equal(getMapRevision(mapDir), revisionBefore);
    await assertInternalClean(root);

    await assert.rejects(() =>
      runFileTransaction({
        dataDir: root,
        mapDirs: [mapDir],
        prepare: async (builder) => {
          await builder.write(path.join(mapDir, "map.json"), '{"changed":true}');
          throw new Error("prepare validation failed");
        },
      }),
    );
    assert.equal(await fse.readFile(path.join(mapDir, "map.json"), "utf-8"), JSON.stringify({
      id: "root",
      label: "旧地图",
      children: [],
      _version: 17,
    }, null, 2));
    assert.equal(getMapRevision(mapDir), revisionBefore);
    await assertInternalClean(root);

    const committed = await runFileTransaction({
      dataDir: root,
      mapDirs: [mapDir],
      prepare: async (builder) => {
        await builder.write(path.join(mapDir, "map.json"), '{"changed":true}');
      },
    });
    assert.equal(committed.committed, true);
    assert.equal(getMapRevision(mapDir), revisionBefore + 1);
    assert.equal(committed.revisions[mapDir.toLowerCase()] ?? Object.values(committed.revisions)[0], revisionBefore + 1);
    await assertInternalClean(root);
  });

  it("shared gate transactions overlap; an exclusive transaction waits for them", async () => {
    await seedScenario(root, "write");
    const mapDir = scenarioMapDir(root);
    const gate = new Gate("beforeDecide");
    const txADone = runFileTransaction({
      dataDir: root,
      mapDirs: [mapDir],
      gateMode: "shared",
      label: "shared-A",
      hooks: { beforeDecide: () => gate.pause() },
      prepare: async (builder) => {
        await builder.write(path.join(mapDir, "nodes", "a.txt"), "A");
      },
    });
    await gate.waitArrival();

    const secondGate = new Gate("prepare-B");
    let bPrepared = false;
    const txB = runFileTransaction({
      dataDir: root,
      mapDirs: [mapDir],
      gateMode: "exclusive",
      label: "exclusive-B",
      timeoutMs: 5_000,
      prepare: async (builder) => {
        bPrepared = true;
        await secondGate.pause();
        await builder.write(path.join(mapDir, "nodes", "b.txt"), "B");
      },
    });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(bPrepared, false, "exclusive gate must wait for the shared transaction");
    gate.release();
    await txADone;
    await secondGate.waitArrival();
    secondGate.release();
    const resB = await txB;
    assert.equal(resB.committed, true);
    assert.equal(await fse.readFile(path.join(mapDir, "nodes", "a.txt"), "utf-8"), "A");
    assert.equal(await fse.readFile(path.join(mapDir, "nodes", "b.txt"), "utf-8"), "B");
  });
});

async function seedExpectedBefore(scenario: CrashScenario): Promise<Record<string, string>> {
  const tmp = await fse.mkdtemp(path.join(os.tmpdir(), "kw-expected-before-"));
  try {
    await seedScenario(tmp, scenario);
    return await listFiles(scenarioMapDir(tmp));
  } finally {
    await removeDirWithRetry(tmp);
  }
}
