/**
 * 交叉功能测试 C11 — withWriteLock 串行化未破坏
 *
 * 守护不变式 INV-4a：锁失效导致文件级损坏（区别于业务级半成品——文件级损坏不可回退）。
 *
 * 验证点：
 *   1. 串行化保证：多个并发 withWriteLock 操作依次执行，无重叠区间。
 *   2. 并发写同一节点不损坏文件：最终 node.json 是合法 JSON、可解析、内容是某次写入的完整值。
 *   3. 并发 addNode 不同子节点到同一父：父节点 children 含全部子节点，无丢失。
 *   4. 返回值正确：每个 fn 的返回值正确传回，不被其他 fn 污染。
 *   5. 错误不影响后续：一个 fn 抛错后锁释放，后续 fn 仍能正常执行。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { MapService } from "./map-service.js";
import type { KnowledgeNode } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), "data-test", "cross-func-c11-write-lock");

interface Interval {
  start: number;
  end: number;
  id: number;
}

describe("C11 withWriteLock serialization", () => {
  let service: MapService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    service = new MapService(TEST_DIR);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("serializes concurrent withWriteLock calls for the same user (no overlap)", async () => {
    await service.initUser("user1", [{ id: "math", label: "数学" }]);

    const intervals: Interval[] = [];

    const trackedFn = async (id: number, delayMs: number): Promise<number> => {
      const start = Date.now();
      // 在持有锁期间人为制造延迟，使重叠在时间轴上可观察
      await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
      const end = Date.now();
      intervals.push({ start, end, id });
      return id;
    };

    // 同一 userId 并发发起 5 个写操作
    const results = await Promise.all([
      service.withWriteLock("user1", () => trackedFn(1, 30)),
      service.withWriteLock("user1", () => trackedFn(2, 30)),
      service.withWriteLock("user1", () => trackedFn(3, 30)),
      service.withWriteLock("user1", () => trackedFn(4, 30)),
      service.withWriteLock("user1", () => trackedFn(5, 30)),
    ]);

    // 返回值正确传回
    assert.deepEqual(results.sort((a, b) => a - b), [1, 2, 3, 4, 5]);

    // 断言无重叠：按 start 排序后，前一个 end <= 后一个 start
    intervals.sort((a, b) => a.start - b.start);
    for (let i = 1; i < intervals.length; i++) {
      assert.ok(
        intervals[i - 1].end <= intervals[i].start,
        `operations overlapped: ${JSON.stringify(intervals)}`,
      );
    }
  });

  it("concurrent writes to the same node produce valid, non-corrupted JSON", async () => {
    await service.initUser("user1", [{ id: "math", label: "数学" }]);

    const labels = ["label-A", "label-B", "label-C", "label-D"];
    // 每个 fn 在锁内执行 read-modify-write，写不同 label
    const writeLabel = async (label: string): Promise<void> => {
      await service.withWriteLock("user1", async () => {
        // readNode 会合并 node.json + mastery.json
        const node = await service.readNode("user1", "math");
        const updated: KnowledgeNode = { ...node, label };
        await service.writeNode("user1", updated);
      });
    };

    await Promise.all(labels.map((l) => writeLabel(l)));

    // 最终 node.json 必须是合法 JSON（不是交叉写入的损坏产物）
    const nodePath = path.join(TEST_DIR, "user1", "nodes", "math", "node.json");
    const raw = await fse.readFile(nodePath, "utf-8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      assert.fail(`node.json is not valid JSON (file-level corruption): ${(err as Error).message}\nraw: ${raw}`);
    }

    // label 必须是某次写入的完整值，不是混合损坏的产物
    assert.ok(parsed !== null && typeof parsed === "object", "parsed node.json is not an object");
    const nodeObj = parsed as { label?: unknown };
    assert.ok(
      typeof nodeObj.label === "string" && labels.includes(nodeObj.label),
      `label "${String(nodeObj.label)}" is not one of the written values ${JSON.stringify(labels)} — possible interleaved corruption`,
    );
  });

  it("concurrent addNode of different children under same parent — no child lost", async () => {
    await service.initUser("user1", [{ id: "math", label: "数学" }]);

    const childIds = ["math-c1", "math-c2", "math-c3", "math-c4", "math-c5"];
    const addOps = childIds.map((id) =>
      service.addNode("user1", "math", {
        id,
        label: `子节点-${id}`,
      }),
    );
    await Promise.all(addOps);

    const parent = await service.readNode("user1", "math");
    // 锁保证 parent.children 更新不交叉丢失——全部子节点必须存在
    for (const childId of childIds) {
      assert.ok(
        parent.children.includes(childId),
        `child ${childId} missing from parent.children (lock failure caused lost update): ${JSON.stringify(parent.children)}`,
      );
    }
    assert.equal(parent.children.length, childIds.length, "some children were lost");
  });

  it("preserves return value of each concurrent fn (no cross-pollution)", async () => {
    await service.initUser("user1", [{ id: "math", label: "数学" }]);

    // 每个 fn 返回不同的对象，验证不被其他 fn 污染
    const payloads = [
      { tag: "alpha", n: 1 },
      { tag: "beta", n: 2 },
      { tag: "gamma", n: 3 },
    ];

    const results = await Promise.all(
      payloads.map((p) =>
        service.withWriteLock("user1", async () => {
          await new Promise<void>((r) => setTimeout(r, 15));
          return p;
        }),
      ),
    );

    assert.deepEqual(results, payloads);
  });

  it("releases lock when a fn throws — subsequent fn still runs", async () => {
    await service.initUser("user1", [{ id: "math", label: "数学" }]);

    const failure = new Error("intentional failure in fn");
    let secondRan = false;

    const first = service.withWriteLock("user1", async () => {
      await new Promise<void>((r) => setTimeout(r, 20));
      throw failure;
    });
    const second = service.withWriteLock("user1", async () => {
      secondRan = true;
      return "ok";
    });

    // 第一个应抛错
    await assert.rejects(first, failure);
    // 第二个应正常完成
    const result = await second;
    assert.equal(secondRan, true, "subsequent fn did not run after a failing fn — lock not released");
    assert.equal(result, "ok");
  });

  it("different users do not block each other (per-user lock isolation)", async () => {
    await service.initUser("user1", [{ id: "math", label: "数学" }]);
    await service.initUser("user2", [{ id: "physics", label: "物理" }]);

    const intervals: Interval[] = [];
    const trackedFn = async (id: number, delayMs: number): Promise<number> => {
      const start = Date.now();
      await new Promise<void>((r) => setTimeout(r, delayMs));
      const end = Date.now();
      intervals.push({ start, end, id });
      return id;
    };

    const t0 = Date.now();
    await Promise.all([
      service.withWriteLock("user1", () => trackedFn(1, 40)),
      service.withWriteLock("user2", () => trackedFn(2, 40)),
    ]);
    const elapsed = Date.now() - t0;

    // 不同用户的锁应并行——总耗时远小于串行（40+40=80），允许调度抖动
    assert.ok(
      elapsed < 75,
      `different-user locks appear to serialize (elapsed=${elapsed}ms, expected parallel ~40ms)`,
    );
    // 两个区间应有重叠
    intervals.sort((a, b) => a.start - b.start);
    assert.ok(
      intervals[0].end > intervals[1].start,
      `different-user operations did not overlap — per-user isolation may be broken: ${JSON.stringify(intervals)}`,
    );
  });
});
