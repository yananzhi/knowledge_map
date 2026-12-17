/**
 * release-crash-child.ts — R02 进程级崩溃注入的子进程（P2-3e）。
 *
 * 由 transfer-release-process.test.ts 拉起，在发布协议的关键断点真杀自己
 *（SIGKILL，不跑任何清理），父进程随后以“重启后”的全新服务实例做恢复。
 *
 * 用法：node --import tsx release-crash-child.ts <dataRoot> <userId> <scenario> <opIdFile>
 *   scenario: pre-decision  预览落盘 + 暂存半写后自杀（决定未落盘 → 应回滚）
 *             post-publish  commitPublish 全应用后自杀（应续做 + finalize）
 *             mid-apply     commitPublish 进行中由父进程从外部杀（见测试轮询）
 *
 * 独立进程：与父测试进程零共享内存，崩溃真实性成立。
 */

import fse from "fs-extra";
import path from "node:path";
import { resolveDataSpace, resolveLayout } from "../knowledge-maps/paths.js";
import { resolveMapScope } from "../knowledge-maps/map-scope.js";
import { createPreviewRecord } from "../knowledge-maps/preview-service.js";
import { commitPublish } from "../knowledge-maps/publish-service.js";
import {
  buildTransferChanges,
  buildTransferPreview,
  ensureTransferHandlers,
} from "./transfer-service.js";

async function main(): Promise<void> {
  const [dataRoot, userId, scenario, opIdFile] = process.argv.slice(2);
  if (!dataRoot || !userId || !scenario || !opIdFile) {
    console.error("usage: release-crash-child.ts <dataRoot> <userId> <scenario> <opIdFile>");
    process.exit(2);
  }
  const rootsEnv = process.env.CRASH_ROOTS ?? "function";
  const roots = rootsEnv.split(",").map((r) => r.trim()).filter(Boolean);
  const layout = resolveLayout(dataRoot);
  const space = resolveDataSpace(layout, userId);
  const maps = (await fse.readJson(space.catalogPath)).maps as Array<{
    id: string;
  }>;
  const sourceMapId = maps[0].id;
  const targetMapId = maps[1].id;
  ensureTransferHandlers();
  const source = await resolveMapScope(layout, userId, sourceMapId);
  const target = await resolveMapScope(layout, userId, targetMapId);
  const ctx = {
    layout,
    space,
    userId,
    type: "copy" as const,
    sourceMapId,
    targetMapId,
    parentId: "root",
    input: { roots },
    sourceScope: source,
    targetScope: target,
  };
  const draft = await buildTransferPreview(ctx, "copy");
  const created = await createPreviewRecord(space, {
    type: "copy",
    sourceMapId,
    targetMapId,
    parentId: "root",
    summary: draft.summary,
    effects: draft.effects ?? [],
    facts: draft.facts ?? [],
    warnings: draft.warnings ?? [],
    handlerInput: draft.handler_input,
    objects: draft.objects ?? [],
  });
  const operationId = created.operation.operation_id;
  await fse.writeFile(opIdFile, operationId, "utf-8");

  if (scenario === "pre-decision") {
    // 暂存半写后自杀：operation 仍是 prepared。
    const staging = path.join(space.operationsDir, `${operationId}.staging`);
    await fse.ensureDir(staging);
    await fse.outputFile(path.join(staging, "partial.tmp"), "uncommitted");
    process.kill(process.pid, "SIGKILL");
    return;
  }

  const changes = await buildTransferChanges(ctx, created.preview, "copy");
  if (scenario === "post-publish") {
    await commitPublish(space, { operationId, changes });
    process.kill(process.pid, "SIGKILL");
    return;
  }
  if (scenario === "mid-apply") {
    // 父进程从外部杀（轮询到部分应用后动手）；这里只管跑。
    // 即使父进程没来得及杀（发布跑完），操作记录仍是 committing，恢复路径一致。
    await commitPublish(space, { operationId, changes });
    process.exit(0);
    return;
  }
  console.error(`unknown scenario: ${scenario}`);
  process.exit(2);
}

void main().catch((err: unknown) => {
  console.error(`CRASH_CHILD_FATAL: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  process.exit(1);
});
