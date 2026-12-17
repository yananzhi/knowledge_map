/**
 * Phase6 重写（原 Step 5 TDD review — ConfigService × guided_learning）。
 *
 * 旧开关字段已删，保留的契约：updateContentGen 全量替换语义、非法值拒绝且不落盘、
 * 并发 last-writer-wins；新增：脏 config（残留两开关）读取即清洗。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { removeDirWithRetry } from "../_test-utils.js";
import { ConfigService } from "./config-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test-config-service-guided");
const USER = "testuser";

const FULL = {
  intro_generation_mode: "single-file" as const,
  review_animation_mode: "always" as const,
  page_generation_style: "animation" as const,
  self_check_mode: "off" as const,
};

describe("ConfigService × content_gen（Phase6：四字段）", () => {
  let service: ConfigService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    service = new ConfigService(TEST_DIR);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  // --- S2 边界：全量替换语义 -------------------------------------------

  it("S2: 部分 payload 把其余字段重置为 zod default", async () => {
    await service.updateContentGen(USER, FULL);
    // 只更新 self_check_mode，其余字段缺失 → default 回填
    await service.updateContentGen(USER, { self_check_mode: "auto" } as never);
    const cfg = await service.readConfig(USER);
    assert.equal(cfg.content_gen?.self_check_mode, "auto", "self_check 更新为 auto");
    // 其余字段被全量替换语义重置（不是保留旧值）
    assert.equal(cfg.content_gen?.intro_generation_mode, "simple", "intro_generation_mode 被重置为 simple");
    assert.equal(cfg.content_gen?.page_generation_style, "diagram", "page_generation_style 被重置为 diagram");
  });

  it("S2: 全字段 payload 保留所有字段（前端 4 字段补传路径）", async () => {
    await service.updateContentGen(USER, FULL);
    await service.updateContentGen(USER, { ...FULL, self_check_mode: "auto" });
    const cfg = await service.readConfig(USER);
    assert.equal(cfg.content_gen?.self_check_mode, "auto");
    assert.equal(cfg.content_gen?.intro_generation_mode, "single-file", "intro 保留");
    assert.equal(cfg.content_gen?.page_generation_style, "animation", "style 保留");
    assert.equal(cfg.content_gen?.review_animation_mode, "always", "review 保留");
  });

  // --- S3 异常：非法值拒绝 + 已落盘配置不变 ----------------------------

  for (const bad of ["yes", 1, 0, null, "true"]) {
    it(`S3: 非法 self_check_mode=${JSON.stringify(bad)} 抛错且不落盘`, async () => {
      await service.updateContentGen(USER, FULL);
      await assert.rejects(
        () => service.updateContentGen(USER, { ...FULL, self_check_mode: bad as never }),
        /Invalid content_gen config/,
      );
      // 落盘配置保持原值（safeParse 失败 → 不进入 writeConfig）
      const cfg = await service.readConfig(USER);
      assert.equal(cfg.content_gen?.self_check_mode, "off", "旧值未被污染");
    });
  }

  it("S3: readConfig 对脏 config（残留 batch_mode/guided_learning）即读即清洗", async () => {
    await service.updateContentGen(USER, FULL);
    const configPath = path.join(TEST_DIR, USER, "config.json");
    const raw = await fse.readJson(configPath);
    raw.content_gen = { ...raw.content_gen, batch_mode: true, guided_learning: true };
    await fse.writeJson(configPath, raw, { spaces: 2 });
    const cfg = await service.readConfig(USER);
    assert.equal((cfg.content_gen as Record<string, unknown>)?.batch_mode, undefined, "batch_mode 被清洗");
    assert.equal((cfg.content_gen as Record<string, unknown>)?.guided_learning, undefined, "guided_learning 被清洗");
    assert.equal(cfg.content_gen?.self_check_mode, "off", "其余字段不受影响");
  });

  // --- S5 并发：last-writer-wins，无字段级合并 -------------------------

  it("S5: 两个基于陈旧快照的并发全量写入 → 最后一次整体胜出（无合并）", async () => {
    await service.updateContentGen(USER, FULL);
    // 两个「客户端」各自读到旧快照后，只改自己关心的字段做全量写
    const writerA = service.updateContentGen(USER, { ...FULL, self_check_mode: "auto" });
    const writerB = service.updateContentGen(USER, { ...FULL, intro_generation_mode: "simple" as const });
    await Promise.all([writerA, writerB]);
    const cfg = await service.readConfig(USER);
    const final = cfg.content_gen!;
    const isA = final.self_check_mode === "auto" && final.intro_generation_mode === "single-file";
    const isB = final.self_check_mode === "off" && final.intro_generation_mode === "simple";
    assert.ok(
      isA || isB,
      `最终状态必须是两个完整 payload 之一（last-writer-wins），实际：${JSON.stringify(final)}`,
    );
  });
});
