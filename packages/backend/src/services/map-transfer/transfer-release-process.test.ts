import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fse from "fs-extra";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { removeDirWithRetry } from "../../_test-utils.js";
import { resolveDataSpace, resolveLayout } from "../knowledge-maps/paths.js";
import { readOperation } from "../knowledge-maps/operation-service.js";
import {
  finalizePublish,
  recoverOperation,
} from "../knowledge-maps/publish-service.js";
import {
  FIXTURE_MAP_A,
  FIXTURE_MAP_B,
  createTwoMapsV1,
} from "../../test-cases/_fixtures/multi-map/fixtures.js";

/**
 * transfer-release-process.test.ts — R02 进程级崩溃注入（P2-3e）。
 *
 * 与 transfer-release.test.ts（同进程确定性注入）互补：子进程在发布协议的
 * 关键断点被真杀（SIGKILL，无清理），父进程以“重启后”的全新服务实例恢复。
 *   T1 pre-decision：决定未落盘 → rolled-back，两图 pristine。
 *   T2 post-publish：全应用后死于 finalize 前 → resumed + finalize → completed。
 *   T3 mid-apply：外部在部分应用后杀 → resumed + finalize → completed，全量一致。
 *
 * 诚实边界：杀的时机由父进程轮询磁盘状态决定（journal/目标文件），不是指令级精确；
 * 但恢复正确性不依赖杀点（journal 幂等），任一切点断言都成立。
 */
const TEST_DIR = path.join(process.cwd(), "data-test-map-transfer-release-process");
const USER = "default";
const CHILD = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "release-crash-child.ts",
);

function space() {
  return resolveDataSpace(resolveLayout(TEST_DIR), USER);
}

function journalPath(operationId: string): string {
  return path.join(space().operationsDir, `${operationId}.staging`, "journal.json");
}

async function waitFor(
  desc: string,
  check: () => Promise<boolean>,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`等待超时：${desc}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

function runChild(
  scenario: "pre-decision" | "post-publish" | "mid-apply",
  opIdFile: string,
  extraEnv: Record<string, string> = {},
): ChildProcess {
  const child = spawn(
    process.execPath,
    ["--import", "tsx", CHILD, TEST_DIR, USER, scenario, opIdFile],
    {
      cwd: path.join(process.cwd()),
      env: { ...process.env, CODEBUDDY_SAFE_DELETE_ENABLED: "0", ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stderr = "";
  child.stdout?.on("data", () => undefined);
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf-8");
  });
  (child as ChildProcess & { collectedStderr?: () => string }).collectedStderr = () => stderr;
  return child;
}

async function waitExit(child: ChildProcess): Promise<{ code: number | null; signal: string | null }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return { code: child.exitCode, signal: child.signalCode };
  }
  return new Promise((resolve) => {
    child.on("exit", (code, signal) => resolve({ code, signal }));
  });
}

/**
 * 断言子进程被真杀：POSIX 下 signal=SIGKILL；Windows 下 SIGKILL 落为 code=1
 *（TerminateProcess，无 signal）。code=2（用法错）与 code=0（正常退出）都不算杀死；
 * code=1 时 stderr 不得含 CRASH_CHILD_FATAL（子进程报错也 exit 1，但带致命标记；
 * fixture 自带的 batch 损坏告警是预期日志，不算）。
 */
function assertKilled(
  child: ChildProcess,
  outcome: { code: number | null; signal: string | null },
  message: string,
): void {
  const stderr = (child as ChildProcess & { collectedStderr?: () => string }).collectedStderr?.() ?? "";
  assert.ok(
    outcome.signal === "SIGKILL" || (outcome.code === 1 && !stderr.includes("CRASH_CHILD_FATAL")),
    `${message}：实际 signal=${outcome.signal} code=${outcome.code} stderr=${JSON.stringify(stderr.slice(0, 300))}`,
  );
}

describe("R02 进程级崩溃注入", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await createTwoMapsV1(TEST_DIR, USER);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("T1 决定前崩溃：重启回滚，两图 pristine", async () => {
    const opIdFile = path.join(TEST_DIR, "opid.txt");
    const child = runChild("pre-decision", opIdFile);
    assertKilled(child, await waitExit(child), "子进程应被真杀");
    const operationId = (await fse.readFile(opIdFile, "utf-8")).trim();
    assert.equal((await readOperation(space(), operationId))?.status, "prepared");

    assert.equal(await recoverOperation(space(), operationId), "rolled-back");
    assert.equal((await readOperation(space(), operationId))?.status, "cancelled");
    // 两图无残留：B 无副本，A 完整。
    assert.equal(
      await fse.pathExists(path.join(space().mapDirOf(FIXTURE_MAP_B), "nodes", "function-n2")),
      false,
    );
    assert.equal(
      await fse.pathExists(path.join(space().mapDirOf(FIXTURE_MAP_A), "nodes", "function", "intro.html")),
      true,
    );
  });

  it("T2 发布后、finalize 前崩溃：重启续做 → completed", async () => {
    const opIdFile = path.join(TEST_DIR, "opid.txt");
    const child = runChild("post-publish", opIdFile);
    assertKilled(child, await waitExit(child), "子进程应被真杀");
    const operationId = (await fse.readFile(opIdFile, "utf-8")).trim();
    assert.equal((await readOperation(space(), operationId))?.status, "committing");

    assert.equal(await recoverOperation(space(), operationId), "resumed");
    const previewFile = await fse.readJson(space().operationPreviewPathOf(operationId));
    await finalizePublish(space(), operationId, {
      summary: previewFile.preview.summary ?? null,
      objects: previewFile.preview.objects ?? [],
    });
    assert.equal((await readOperation(space(), operationId))?.status, "completed");
    const copied = await fse.readFile(
      path.join(space().mapDirOf(FIXTURE_MAP_B), "nodes", "function-n2", "intro.html"),
      "utf-8",
    );
    assert.ok(copied.includes("KW_A_FUNCTION"), "副本内容应完整");
  });

  it("T3 应用中段被外部杀：重启续做 → completed，全量一致", { timeout: 120000 }, async () => {
    // 250 叶大子树：拉长 apply 窗口，保证杀点落在应用中段。
    const mapA = space().mapDirOf(FIXTURE_MAP_A);
    const children: string[] = [];
    for (let i = 0; i < 250; i++) {
      const id = `bulk-${i}`;
      children.push(id);
      await fse.outputJson(path.join(mapA, "nodes", id, "node.json"), {
        _version: 3,
        id,
        label: `批量 ${i}`,
        parent: "function",
        children: [],
        html_files: [],
      });
    }
    const functionNode = await fse.readJson(path.join(mapA, "nodes", "function", "node.json"));
    functionNode.children = [...(functionNode.children ?? []), ...children];
    await fse.writeJson(path.join(mapA, "nodes", "function", "node.json"), functionNode);

    const opIdFile = path.join(TEST_DIR, "opid.txt");
    const child = runChild("mid-apply", opIdFile);
    await waitFor("子进程写出 operationId", async () => fse.pathExists(opIdFile), 30000);
    const operationId = (await fse.readFile(opIdFile, "utf-8")).trim();

    // 等 journal 落盘（决定已持久化），再等首个副本目录出现（应用已开始），然后杀。
    await waitFor("journal 落盘", async () => fse.pathExists(journalPath(operationId)), 30000);
    const journal = await fse.readJson(journalPath(operationId));
    const firstDir = (journal.entries as Array<{ kind: string; target: string }>).find(
      (e) => e.kind === "create-dir",
    );
    assert.ok(firstDir, "journal 应含 create-dir 条目");
    await waitFor(
      "首个副本目录出现",
      async () => fse.pathExists(path.join(space().spaceRoot, firstDir.target)),
      30000,
    );
    // 此时应用进行中（250+ 条目跑不完）：从外部杀。
    child.kill("SIGKILL");
    const { signal, code } = await waitExit(child);
    assert.ok(signal === "SIGKILL" || code === 0, `子进程应被杀或已跑完，实际 signal=${signal} code=${code}`);

    // 无论杀点在哪：恢复 → completed，全量一致（幂等重放保证）。
    const action = await recoverOperation(space(), operationId);
    assert.ok(action === "resumed" || action === "nothing", `恢复动作应为 resumed/nothing，实际 ${action}`);
    const previewFile = await fse.readJson(space().operationPreviewPathOf(operationId));
    await finalizePublish(space(), operationId, {
      summary: previewFile.preview.summary ?? null,
      objects: previewFile.preview.objects ?? [],
    });
    assert.equal((await readOperation(space(), operationId))?.status, "completed");
    const copiedRoot = await fse.readJson(
      path.join(space().mapDirOf(FIXTURE_MAP_B), "nodes", "function-n2", "node.json"),
    );
    assert.equal(copiedRoot.children.length, 250, "副本子树应完整（250 叶全量）");
    assert.equal(
      await fse.pathExists(path.join(space().mapDirOf(FIXTURE_MAP_B), "nodes", "bulk-0", "node.json")),
      true,
    );
    assert.equal(
      await fse.pathExists(path.join(space().mapDirOf(FIXTURE_MAP_B), "nodes", "bulk-249", "node.json")),
      true,
    );
  });
});
