/**
 * review-log-service.test.ts — P3: 新链路审核台账（reviews.jsonl）。
 *
 * 一行一次审核：次数/verdict/输入输出规模/LLM 时长可查可聚合，
 * 替代正则扒 raw log。只记新链路（generic + review-v2），老 review 不埋点。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import {
  ReviewLogService,
  verdictOfReport,
  issuesFoundOfReport,
  type ReviewLedgerRecord,
} from "./review-log-service.js";
import { removeDirWithRetry } from "../_test-utils.js";

const TEST_DIR = path.join(process.cwd(), `data-test-review-log-${process.pid}-${Date.now()}`);
const USER = "u1";

function record(overrides: Partial<ReviewLedgerRecord> = {}): ReviewLedgerRecord {
  return {
    ts: "2026-10-11T00:00:00.000Z",
    traceId: "t-1",
    sessionId: "s-1",
    nodeId: "n1",
    filename: "n1.html",
    skill: "review-v2",
    focus: "all",
    problem: "看看动画",
    verdict: "passed",
    issuesFound: 0,
    editsApplied: 0,
    steps: 2,
    durationMs: 3000,
    llmMs: 2900,
    toolMs: 100,
    maxConnectMs: 500,
    inputTokens: 1200,
    outputTokens: 300,
    inputChars: 4000,
    toolResultChars: 2000,
    mode: "auto",
    trigger: "review_page",
    model: "m",
    protocol: "openai",
    rawLogRef: "llm-raw-logs/s-1.log",
    traceRef: "traces/agents/ag_x.jsonl",
    ...overrides,
  };
}

describe("ReviewLogService (P3)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("append 后 readRecent 读回同一行", async () => {
    const svc = new ReviewLogService(TEST_DIR);
    await svc.appendReview(USER, record({ nodeId: "n-abc" }));
    const recent = await svc.readRecent(USER, 10);
    assert.equal(recent.length, 1);
    assert.equal(recent[0].nodeId, "n-abc");
    assert.equal(recent[0].verdict, "passed");
  });

  it("readRecent 按 limit 取尾部（最新在后）", async () => {
    const svc = new ReviewLogService(TEST_DIR);
    await svc.appendReview(USER, record({ nodeId: "n1" }));
    await svc.appendReview(USER, record({ nodeId: "n2" }));
    await svc.appendReview(USER, record({ nodeId: "n3" }));
    const recent = await svc.readRecent(USER, 2);
    assert.deepEqual(recent.map((r) => r.nodeId), ["n2", "n3"]);
  });

  it("空文件/缺文件 → readRecent 空数组，stats 零值", async () => {
    const svc = new ReviewLogService(TEST_DIR);
    assert.deepEqual(await svc.readRecent(USER, 10), []);
    const stats = await svc.stats(USER);
    assert.equal(stats.total, 0);
    assert.equal(stats.durationP50, 0);
  });

  it("坏行跳过（不炸整表）", async () => {
    const svc = new ReviewLogService(TEST_DIR);
    await svc.appendReview(USER, record({ nodeId: "good-1" }));
    await fse.appendFile(
      path.join(TEST_DIR, USER, "review-logs", "reviews.jsonl"),
      "{broken-json\n",
    );
    await svc.appendReview(USER, record({ nodeId: "good-2" }));
    const recent = await svc.readRecent(USER, 10);
    assert.deepEqual(recent.map((r) => r.nodeId), ["good-1", "good-2"]);
    assert.equal((await svc.stats(USER)).total, 2);
  });

  it("stats 聚合：verdict 分布 + 时长 p50/p90/max + token 合计", async () => {
    const svc = new ReviewLogService(TEST_DIR);
    await svc.appendReview(USER, record({ verdict: "passed", durationMs: 1000, inputTokens: 100, outputTokens: 10 }));
    await svc.appendReview(USER, record({ verdict: "issues-fixed", durationMs: 2000, inputTokens: 200, outputTokens: 20 }));
    await svc.appendReview(USER, record({ verdict: "issues-unfixed", durationMs: 3000, inputTokens: 300, outputTokens: 30 }));
    await svc.appendReview(USER, record({ verdict: "failed", durationMs: 4000, inputTokens: undefined, outputTokens: undefined }));
    const stats = await svc.stats(USER);
    assert.equal(stats.total, 4);
    assert.deepEqual(stats.byVerdict, { passed: 1, "issues-fixed": 1, "issues-unfixed": 1, failed: 1, unknown: 0 });
    assert.equal(stats.durationP50, 2000);
    assert.equal(stats.durationP90, 4000);
    assert.equal(stats.durationMax, 4000);
    assert.equal(stats.totalInputTokens, 600);
    assert.equal(stats.totalOutputTokens, 60);
  });
});

describe("verdict/issues 推导 (P3)", () => {
  it("passed/issues-fixed/issues-unfixed/failed 四态", () => {
    assert.equal(verdictOfReport("✅ 审核通过", "completed", 0), "passed");
    assert.equal(verdictOfReport("⚠️ 审核发现 2 个问题，已修复 2 个", "completed", 2), "issues-fixed");
    assert.equal(verdictOfReport("⚠️ 审核发现 1 个问题，已修复 0 个", "completed", 0), "issues-unfixed");
    assert.equal(verdictOfReport("anything", "failed", 0), "failed");
  });

  it("editsApplied>0 但文本没写修复数 ⇒ issues-fixed", () => {
    assert.equal(verdictOfReport("⚠️ 审核发现问题，已修好", "completed", 3), "issues-fixed");
  });

  it("无标记文本 ⇒ unknown（N3 观测口径）", () => {
    assert.equal(verdictOfReport("让我再检查一下……", "completed", 0), "unknown");
  });

  it("issuesFound 取数", () => {
    assert.equal(issuesFoundOfReport("⚠️ 审核发现 3 个问题"), 3);
    assert.equal(issuesFoundOfReport("✅ 审核通过"), 0);
  });
});
