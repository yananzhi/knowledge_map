/**
 * skill.spec.mjs — Packaged-app E2E: Skill 链（长程 batch + 系统学习）。
 *
 * 补 basic/nodes 未覆盖的 Skill 链路：在**打包态**（混淆 backend.js + asar + 平台适配层）
 * 里跑真 LLM，验证 activate_skill → run2 载对应工具（batch 句柄 / 8 学习工具 + bridge）
 * 在安装后运行时真的通（源码层用例盖不住 asar / bare specifier / 后端子进程读文件等）。
 *
 * 每个 step = fresh app + 真 LLM（deepseek-v4.1-flash，无代理），约 2-4 分钟/步。
 * 断言边界（诚实）：只验「激活 + 关键工具卡片出现」。batch 额外等 done（快）；
 * learning 回合要生成诊断摸底卷（实测 >15 分钟），不等 done，终态由后端真机用例覆盖。
 */
import { expect, step, BASE_DATA } from "./test-harness.mjs";
import { launchPackagedApp, defaultExePath } from "./launch-packaged-app.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const EXE = process.env.EXE_PATH ? path.resolve(process.env.EXE_PATH) : defaultExePath(PROJECT_ROOT);

/** 读后端真机钥匙（deepseek），seed 进打包 app 的 dataDir/default/config.json。 */
function readRealLlmConfig() {
  const cfgPath = path.join(PROJECT_ROOT, "packages/backend/src/test-cases/test-config.json");
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf-8"));
  if (!cfg?.real_llm || typeof cfg.real_llm !== "object") {
    throw new Error("test-config.json 缺 real_llm 对象（打包 Skill e2e 需真 LLM）");
  }
  return cfg.real_llm;
}

/**
 * 真 LLM 可用性：test-config.json 有 real_llm 对象。无则整段 SKIP（release 套件
 * 约定“不含 real LLM、不需 API key”，故无钥匙机器上自动跳过，不算失败）。
 * SKIP_PACKAGED_SKILL_E2E=1 可强制跳过。
 */
function realLlmAvailable() {
  if (process.env.SKIP_PACKAGED_SKILL_E2E === "1") return false;
  try {
    readRealLlmConfig();
    return true;
  } catch {
    return false;
  }
}

/**
 * fresh session + seed LLM config。
 *
 * 坑：app 首启 `initSeedData`（无 map.json 即触发）会把 config.json 一并覆盖，
 * 所以**不能**在启动前写 config——必须等 app 起来（seed 完成）后再写，然后 reload
 * 让前端重新拉 config。ConfigService 每次请求都读盘，故后端无需重启。
 */
async function freshSessionWithLlm(testName, cdpPort) {
  const real = readRealLlmConfig();
  const dataDir = path.join(BASE_DATA, testName);
  fs.rmSync(dataDir, { recursive: true, force: true });

  const s = await launchPackagedApp({ exePath: EXE, dataDir, cdpPort, renderStabilizeMs: 7000 });

  // seed 完成后写入真 LLM config（含 active_llm）。
  //
  // 多地图布局注意：打包 app 首启已经把数据迁到
  // `_knowledge-maps/default/{catalog.json, settings/, maps/}`，后端读的是
  // `settings/config.json`。只写旧布局 `default/config.json` 时，后端仍看
  // 迁移出来的 clean config（没有 llms）→ 聊天报「未配置模型」/ 等不到 Skill 卡片。
  const userDir = path.join(dataDir, "default");
  fs.mkdirSync(userDir, { recursive: true });
  const v1ConfigPath = path.join(dataDir, "_knowledge-maps", "default", "settings", "config.json");
  let baseConfig = {
    _version: 15,
    content_gen: {
      intro_generation_mode: "simple",
      review_animation_mode: "auto",
      page_generation_style: "diagram",
      self_check_mode: "auto",
      visual_review_mode: "auto",
    },
    privacyPolicyAccepted: true,
    language: "zh-CN",
  };
  if (fs.existsSync(v1ConfigPath)) {
    try {
      baseConfig = { ...baseConfig, ...JSON.parse(fs.readFileSync(v1ConfigPath, "utf-8")) };
    } catch {
      // 不可读就按默认形状覆盖；seed 完成后这里通常是刚写出的合法 JSON。
    }
  }
  const seededConfig = {
    ...baseConfig,
    _version: 15,
    llms: { "deepseek v4.1 flash": { ...real, max_tokens: real.max_tokens ?? 30000 } },
    active_llm: "deepseek v4.1 flash",
  };
  const configJson = JSON.stringify(seededConfig, null, 2);
  // V1 共享设置（后端实际读取）+ 旧布局（迁移/回退兼容）都写一份。
  fs.mkdirSync(path.dirname(v1ConfigPath), { recursive: true });
  fs.writeFileSync(v1ConfigPath, configJson);
  fs.writeFileSync(path.join(userDir, "config.json"), configJson);
  // reload：前端重新 fetch /api/config/default 拿到 LLM
  await s.page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
  await s.page.waitForSelector("svg", { timeout: 30000 }).catch(() => {});
  await s.page.waitForTimeout(3000);
  return s;
}

async function sendChat(page, prompt) {
  const textarea = page.locator("textarea").first();
  await textarea.waitFor({ state: "visible", timeout: 30000 });
  await textarea.fill(prompt);
  await page.locator('button[aria-label="发送消息"]').click();
}

export async function runSpec() {
  console.log("\n=== packaged-app: Skill chain (batch / learning) ===");
  if (!realLlmAvailable()) {
    console.log("  SKIP: 无真 LLM 配置（test-config.json real_llm）或 SKIP_PACKAGED_SKILL_E2E=1 — release 套件不含 real LLM");
    return;
  }

  // --- step 1: 批量建页链（activate_skill(batch) → start_batch）---
  await step("批量建页请求 → activate_skill(batch) → start_batch 卡片", async () => {
    const s = await freshSessionWithLlm("skill-batch", 9290);
    await sendChat(
      s.page,
      "批量生成3个主题的学习页面：勾股定理、直角三角形、平方根，每个主题各生成一个介绍页。",
    );
    const activateCard = s.page.locator(".tool-result-card", { hasText: "已激活" });
    await activateCard.first().waitFor({ state: "visible", timeout: 6 * 60 * 1000 });
    const startCard = s.page.locator(".tool-result-card", { hasText: "后台批量任务已启动" });
    await startCard.first().waitFor({ state: "visible", timeout: 6 * 60 * 1000 });
    // done：停止按钮消失
    await expect(s.page.locator('button[aria-label="停止生成"]')).toHaveCount(0, { timeout: 6 * 60 * 1000 });
    return s;
  });

  // --- step 2: 系统学习链（activate_skill(learning) → run2 载学习工具）---
  await step("系统学习请求 → activate_skill(learning) 激活卡片", async () => {
    const s = await freshSessionWithLlm("skill-learning", 9291);
    await sendChat(s.page, "系统学勾股定理");
    const activateCard = s.page.locator(".tool-result-card", { hasText: "learning" });
    await activateCard.first().waitFor({ state: "visible", timeout: 6 * 60 * 1000 });
    // 只验到「激活 + 学习工具真的被调用」：learning 挂载后要查前置关系、生成诊断
    // 摸底卷，打包态实测 15 分钟仍在出卷（LLM 长回合），等 done 会让本步变成
    // 环境超时而不是机制回归。回合终态由后端真机用例覆盖（见文件头断言边界）。
    const learningToolCard = s.page.locator(".tool-result-card", {
      hasText: /条关系|诊断摸底卷|必须先学/,
    });
    await learningToolCard.first().waitFor({ state: "visible", timeout: 6 * 60 * 1000 });
    return s;
  });
}
