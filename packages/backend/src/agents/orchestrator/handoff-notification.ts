import { createHash } from "node:crypto";
import path from "node:path";
import fse from "fs-extra";
import { ChatService } from "../../services/chat-service.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { atomicRename } from "../../services/concurrency/atomic-rename.js";
import { logWarn } from "../../services/logger.js";
import { confirmationQuestion, manualResolutionQuestion } from "./handoff-confirmation.js";

/** 通知去重与任务完成状态分离；通知丢失不能改变交接状态。 */
export async function reportHandoffWaiting(userId: string, dataDir: string, batchId: string): Promise<boolean> {
  const service = new TaskBatchService(dataDir);
  try {
    return await service.withBatchWrite(userId, batchId, async () => {
      const batch = await service.readBatch(userId, batchId);
      if (!batch.parentSessionId || batch.status === "failed" || batch.status === "completed") return false;
      const waiting = Object.values(batch.tasks).filter((task) => task.type === "main-agent" &&
        (task.handoff?.state === "needs_user" || task.handoff?.state === "uncertain"));
      if (!waiting.length) return false;
      const content = `后台任务需要处理后才能继续（batch_id=${batchId}）：\n` +
        waiting.map((task) => {
          const confirmation = task.handoff?.confirmation;
          return `- ${task.id}：${task.handoff?.reason ?? "需要核对交接结果"}` +
            (confirmation && !confirmation.approved ? `\n${confirmationQuestion(batchId, task.id, confirmation.nodeId, confirmation.referrers)}` : "") +
            ((!confirmation || confirmation.approved) && task.handoff?.attemptId ? `\n${manualResolutionQuestion(batchId, task.id, task.handoff.attemptId, task.spec.description, task.handoff.reason ?? "需要核对")}` : "");
        }).join("\n");
      const hash = createHash("sha256").update(content).digest("hex");
      const dir = path.join(dataDir, userId, "handoff-notifications");
      const marker = path.join(dir, `${batchId}.json`);
      if (await fse.pathExists(marker)) {
        const previous: { hash?: string } = await fse.readJson(marker);
        if (previous.hash === hash) return false;
      }
      await new ChatService(dataDir).appendMessage(userId, batch.parentSessionId, { role: "assistant", content, ts: new Date().toISOString() });
      await fse.ensureDir(dir);
      const tmp = `${marker}.tmp`;
      await fse.writeJson(tmp, { hash });
      await atomicRename(tmp, marker);
      return true;
    });
  } catch (err) {
    logWarn("handoff-notification: 等待通知失败", { userId, batchId, err: err instanceof Error ? err.message : String(err) });
    return false;
  }
}
