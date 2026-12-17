/**
 * c6-isolation-review.test.ts — Phase6 重写（原 C6 退役形状评审）。
 *
 * C6 前半锁定的“字段与接线保留”已终结，新形状（删字段不断链）：
 * - shared guided_learning/batch_mode 字段定义删除（V13 迁移覆盖）
 * - 生产路由 resolveGuidedLearning/resolveBatchMode 删除
 * - run-case guidedLearning 默认 true 删除（恒 Skill 路）
 * - V12→V13 migrator + lazy 清洗存在（旧用户不断链）
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";

const routeSrcPath = path.join(process.cwd(), "src", "routes", "chat-send-routes.ts");
const configSchemaPath = path.join(process.cwd(), "..", "shared", "src", "schemas", "config.ts");
const runnerSrcPath = path.join(process.cwd(), "src", "test-cases", "_runner", "run-case.ts");
const migratorsPath = path.join(process.cwd(), "src", "services", "data-migrators.ts");
const purePath = path.join(process.cwd(), "src", "services", "migration", "pure.ts");

describe("C6-review (Phase6): 字段与接线删除", () => {
  it("shared 两开关字段定义已删", async () => {
    const src = await fse.readFile(configSchemaPath, "utf8");
    assert.ok(!src.includes("guided_learning: z.boolean().default(false)"), "guided_learning 字段应删除");
    assert.ok(!src.includes("batch_mode: z.boolean().default(false)"), "batch_mode 字段应删除");
  });

  it("生产路由旧开关接线已删（恒 Skill 路）", async () => {
    const src = await fse.readFile(routeSrcPath, "utf8");
    assert.ok(
      !src.includes("guidedLearning: await resolveGuidedLearning(userId)"),
      "guidedLearning 路由接线应删除（Phase6 平台化）",
    );
    assert.ok(
      !src.includes("batchMode: await resolveBatchMode(userId)"),
      "batchMode 路由接线应删除（Phase6 平台化）",
    );
  });

  it("run-case guidedLearning 默认 true 已删", async () => {
    const src = await fse.readFile(runnerSrcPath, "utf8");
    assert.ok(!src.includes("options?.guidedLearning"), "runner 不得读 guidedLearning option");
    assert.ok(!src.includes("caseDef.options?.guidedLearning"), "runner 不得读 case guidedLearning option");
    assert.ok(!src.includes("input.guidedLearning"), "runner 不得透传 guidedLearning");
  });

  it("V12→V13 migrator + lazy 清洗存在（旧用户不断链）", async () => {
    const migrators = await fse.readFile(migratorsPath, "utf8");
    assert.ok(migrators.includes("migrateV12ToV13"), "V12→V13 migrator 应注册");
    assert.ok(migrators.includes("guided_learning"), "migrator 应清洗 guided_learning");
    assert.ok(migrators.includes("batch_mode"), "migrator 应清洗 batch_mode");
    const pure = await fse.readFile(purePath, "utf8");
    assert.ok(pure.includes("guided_learning"), "lazy 迁移应清洗 guided_learning");
    assert.ok(pure.includes("batch_mode"), "lazy 迁移应清洗 batch_mode");
  });
});
