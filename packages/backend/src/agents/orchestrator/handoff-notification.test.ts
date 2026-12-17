import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { TestContext } from "../test-context.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import { createBatchRecord } from "./background-batch.js";
import { reportHandoffWaiting } from "./handoff-notification.js";

const dir = path.join(process.cwd(), `data-test-handoff-notification-${process.pid}-${Date.now()}`);
describe("交接等待通知", () => {
  afterEach(async () => { await removeDirWithRetry(dir); });
  it("等待确认时通知原会话，重复上报不刷屏", async () => {
    const ctx = new TestContext(dir);
    await ctx.initUser("u", []);
    const session = await ctx.chatService.createSession("u");
    const { batchId } = await createBatchRecord({ userId: "u", dataDir: dir, userRequest: "删除旧页", parentSessionId: session.id });
    const service = new TaskBatchService(dir);
    const batch = await service.readBatch("u", batchId);
    batch.status = "running";
    batch.tasks.main = { id: "main", parentId: "root", type: "main-agent", status: "suspended", childIds: [], attempt: 1,
      createdAt: new Date().toISOString(), spec: { type: "main-agent", description: "删除旧页", acceptanceCriteria: [], inputs: {} },
      handoff: { operationId: `${batchId}/main`, state: "needs_user", reason: "旧页有引用，需要确认" } };
    batch.tasks.root.childIds.push("main");
    await service.writeBatch("u", batch);
    assert.equal(await reportHandoffWaiting("u", dir, batchId), true);
    assert.equal(await reportHandoffWaiting("u", dir, batchId), false);
    const messages = (await ctx.chatService.readSession("u", session.id))?.messages ?? [];
    assert.equal(messages.length, 1);
    assert.match(messages[0].content, /旧页有引用/);
    assert.match(messages[0].content, /main/);
  });
});
