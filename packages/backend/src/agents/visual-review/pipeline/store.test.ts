/**
 * store.test.ts — S3.5：`_visual_review.json` 生命周期。
 *
 * 覆盖 D5（8 个取值）：写 / 读 / 原子性 / 损坏容错 / 删除 / 路径约定 / 测试期望登记。
 * 纯 I/O，零网络、零浏览器。可进 smoke manifest。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { removeDirWithRetry } from "../../../_test-utils.js";
import { DEFAULT_WORKSPACE_IGNORES } from "../../../test-cases/_runner/workspace-expectation.js";
import {
  VISUAL_REVIEW_REPORT_FILENAME,
  nodeDirOf,
  readVisualReviewReport,
  removeVisualReviewReport,
  toReport,
  visualReviewReportPath,
  writeVisualReviewReport,
} from "./store.js";
import type { VisualReviewResult } from "./types.js";

const TEST_DIR = path.join(process.cwd(), "data-test", "visual-review-store");
const USER = "u1";
const NODE = "math-fraction";

function result(over: Partial<VisualReviewResult> = {}): VisualReviewResult {
  return {
    nodeId: NODE,
    outcome: "pass",
    findings: [],
    fixedFindings: [],
    fixRounds: 0,
    notes: [],
    durationMs: 12,
    ...over,
  };
}

describe("store / 路径约定", () => {
  it("节点目录 = {dataDir}/{userId}/nodes/{nodeId}", () => {
    assert.equal(nodeDirOf("/d", "u", "n"), path.join("/d", "u", "nodes", "n"));
  });

  it("报告路径在节点目录内，文件名为 _visual_review.json", () => {
    const p = visualReviewReportPath("/d", "u", "n");
    assert.equal(path.basename(p), VISUAL_REVIEW_REPORT_FILENAME);
    assert.equal(path.dirname(p), nodeDirOf("/d", "u", "n"));
  });

  it("【E-6 教训】报告文件名已登记进 DEFAULT_WORKSPACE_IGNORES", () => {
    // _validation.json 的反面教材：只写不读 + 未登记 ⇒ 被测试当成未声明污染。
    // 这条断言锁死"新报告不会重蹈覆辙"。
    assert.ok(
      DEFAULT_WORKSPACE_IGNORES.includes("**/_visual_review.json"),
      "必须登记为运行时产物，否则每个 real 用例都要额外声明它",
    );
  });
});

describe("store / toReport", () => {
  it("pass/issues-remain 等页面级结论 → status: reviewed", () => {
    for (const outcome of ["pass", "fixed", "issues-remain"] as const) {
      assert.equal(toReport(result({ outcome })).status, "reviewed", outcome);
    }
  });

  it("skipped → status: skipped（**记录「为什么没审」同样重要**）", () => {
    const r = toReport(result({ outcome: "skipped", skipReason: "self-check-failed" }));
    assert.equal(r.status, "skipped");
    assert.equal(r.skipReason, "self-check-failed");
  });

  it("degraded → status: degraded + reason", () => {
    const r = toReport(result({ outcome: "degraded", degradeReason: "capture-failed" }));
    assert.equal(r.status, "degraded");
    assert.equal(r.degradeReason, "capture-failed");
  });

  it("带 reportVersion: 1 与 ISO 时间戳", () => {
    const r = toReport(result(), new Date("2026-10-05T00:00:00.000Z"));
    assert.equal(r.reportVersion, 1);
    assert.equal(r.updatedAt, "2026-10-05T00:00:00.000Z");
  });

  it("无 skip/degrade reason 时不写 undefined 字段（盘上更干净）", () => {
    const r = toReport(result());
    assert.equal("skipReason" in r, false);
    assert.equal("degradeReason" in r, false);
  });
});

describe("store / 读写往返", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("写入后可读回（含 findings 明细）", async () => {
    const report = toReport(
      result({
        outcome: "issues-remain",
        findings: [
          {
            target: "anim-a",
            severity: "high",
            kind: "geometry",
            observed: "角度画反了",
            expected: "应更小",
            suggestion: "调小",
          },
        ],
        fixRounds: 1,
      }),
    );
    assert.equal(await writeVisualReviewReport(TEST_DIR, USER, report), true);

    const back = await readVisualReviewReport(TEST_DIR, USER, NODE);
    assert.ok(back !== null);
    assert.equal(back!.outcome, "issues-remain");
    assert.equal(back!.findings.length, 1);
    assert.equal(back!.findings[0].observed, "角度画反了");
    assert.equal(back!.fixRounds, 1);
  });

  it("节点目录不存在时自动创建", async () => {
    await writeVisualReviewReport(TEST_DIR, USER, toReport(result()));
    assert.ok(await fse.pathExists(nodeDirOf(TEST_DIR, USER, NODE)));
  });

  it("重复写覆盖旧报告（updatedAt 更新）", async () => {
    await writeVisualReviewReport(TEST_DIR, USER, toReport(result({ outcome: "pass" }), new Date("2026-01-01T00:00:00Z")));
    await writeVisualReviewReport(
      TEST_DIR,
      USER,
      toReport(result({ outcome: "fixed", fixRounds: 1 }), new Date("2026-06-01T00:00:00Z")),
    );
    const back = await readVisualReviewReport(TEST_DIR, USER, NODE);
    assert.equal(back!.outcome, "fixed");
    assert.equal(back!.updatedAt, "2026-06-01T00:00:00.000Z");
  });

  it("【原子写】不留 tmp 残留文件", async () => {
    await writeVisualReviewReport(TEST_DIR, USER, toReport(result()));
    const files = await fse.readdir(nodeDirOf(TEST_DIR, USER, NODE));
    assert.deepEqual(files, [VISUAL_REVIEW_REPORT_FILENAME], `目录里不该有 tmp：${files.join(", ")}`);
  });

  it("连续 20 次写入不产生 torn JSON（每次都读到合法结构）", async () => {
    for (let i = 0; i < 20; i++) {
      await writeVisualReviewReport(TEST_DIR, USER, toReport(result({ fixRounds: i })));
      const back = await readVisualReviewReport(TEST_DIR, USER, NODE);
      assert.equal(back?.fixRounds, i, `第 ${i} 次写入后读到的应是当次内容`);
    }
  });
});

describe("store / 容错", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("文件不存在 → null（不抛）", async () => {
    assert.equal(await readVisualReviewReport(TEST_DIR, USER, "no-such-node"), null);
  });

  it("【容错】损坏的 JSON → null（不抛，页面照常打开）", async () => {
    const dir = nodeDirOf(TEST_DIR, USER, NODE);
    await fse.ensureDir(dir);
    await fse.writeFile(path.join(dir, VISUAL_REVIEW_REPORT_FILENAME), "{ 这不是合法 JSON", "utf-8");
    assert.equal(await readVisualReviewReport(TEST_DIR, USER, NODE), null);
  });

  it("【容错】结构不认识（缺 reportVersion）→ null", async () => {
    const dir = nodeDirOf(TEST_DIR, USER, NODE);
    await fse.ensureDir(dir);
    await fse.writeJson(path.join(dir, VISUAL_REVIEW_REPORT_FILENAME), { nodeId: NODE, outcome: "pass" });
    assert.equal(await readVisualReviewReport(TEST_DIR, USER, NODE), null);
  });

  it("【容错】顶层是数组 → null", async () => {
    const dir = nodeDirOf(TEST_DIR, USER, NODE);
    await fse.ensureDir(dir);
    await fse.writeJson(path.join(dir, VISUAL_REVIEW_REPORT_FILENAME), [1, 2, 3]);
    assert.equal(await readVisualReviewReport(TEST_DIR, USER, NODE), null);
  });

  it("【容错】reportVersion 不认识的未来版本 → null（不崩）", async () => {
    const dir = nodeDirOf(TEST_DIR, USER, NODE);
    await fse.ensureDir(dir);
    await fse.writeJson(path.join(dir, VISUAL_REVIEW_REPORT_FILENAME), {
      reportVersion: 99,
      nodeId: NODE,
      outcome: "pass",
    });
    assert.equal(await readVisualReviewReport(TEST_DIR, USER, NODE), null);
  });
});

describe("store / 删除", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("删除已存在的报告返回 true，之后读到 null", async () => {
    await writeVisualReviewReport(TEST_DIR, USER, toReport(result()));
    assert.equal(await removeVisualReviewReport(TEST_DIR, USER, NODE), true);
    assert.equal(await readVisualReviewReport(TEST_DIR, USER, NODE), null);
  });

  it("删除不存在的报告返回 false（不抛、不建目录）", async () => {
    assert.equal(await removeVisualReviewReport(TEST_DIR, USER, "ghost"), false);
    assert.equal(await fse.pathExists(nodeDirOf(TEST_DIR, USER, "ghost")), false);
  });
});
