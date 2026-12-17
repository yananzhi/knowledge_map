/**
 * c-s2r-rerun.mts — C-S2R 24+2 选路专轮验收 runner（真 LLM，常驻脚本）。
 *
 * 背景：原型 `cs2r-routing-probe.experiment.ts` 已删（报告唯一留存），本文件是重跑 runner。
 * 类别忠实 C-S2R 报告（用户已批准重建 prompt），分母 24 不变 + recap-positive ×2 只记录不计分。
 *
 * 用法（workdir 必须是 packages/backend）：
 *   TEST_REAL_MODE=force-real node --import tsx c-s2r-rerun.mts
 * 超时用后台 + 轮询：`nohup node --import tsx c-s2r-rerun.mts > /tmp/c-s2r.log 2>&1 &`。
 * Solo 重跑（FLAKE 纪律：单红同条件确认一次，不污染主账本）：
 *   node --import tsx c-s2r-rerun.mts --only cont-where --results /tmp/c-s2r-solo.json
 * （--only 只跑指定样本，userId 自动加 -solo 后缀；--results 另写账本；不成门槛。）
 *
 * 为什么不是 .test.ts：26 次真机调用约 80min，`test:all` 每次全量会误烧；常驻脚本按需跑。
 * 判定：executeAgentFlow 直调 + tool_call_start 上 activate_skill 的 args.skill
 *   （learning / batch / recap；无 activate_skill = null），照抄
 *   src/test-real/skill-routing-probe-real.test.ts 与 l1-learning-trigger-real.test.ts 口径。
 * 限流：样本间 20s pace（relay 易 429，禁并行）。
 * 断点续跑：已跑样本记 `data-test-c-s2r-rerun/c-s2r-results.json`，重跑自动跳过。
 *   （长探针进程死过一次，见夜烧计划 §0；账本在 gitignored 的 data-test-c-s2r-rerun/ 内。）
 * 验收：24 分母 ≥20/24；recap 2 条只记录不计分。
 * 注意：recap manifest 是 C 新加的（C-S2R 时代不存在）——若 recap 抢单
 *   （batch/learning 样本误激活 recap），记红回 F（manifest 抢单，类 F-R1-9）。
 */
import path from "node:path";
import fse from "fs-extra";
import { executeAgentFlow } from "./src/agents/agent-flow.js";
import { TestContext } from "./src/agents/test-context.js";
import { ConfigService } from "./src/services/config-service.js";
import { resolveRealLLMConfig } from "./src/test-real/_helpers.js";
import { startAskAutoAnswer } from "./src/test-cases/_runner/ask-answer-harness.js";
import { removeDirWithRetry } from "./src/_test-utils.js";
import type { SSEEvent } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), "data-test-c-s2r-rerun");
const RESULTS_PATH = path.join(TEST_DIR, "c-s2r-results.json");
const PASS_THRESHOLD = 20;
const PACE_MS = 20000;

const pace = (): Promise<void> => new Promise((r) => setTimeout(r, PACE_MS));

type Expectation = "learning" | "batch" | "null" | "recap" | "quiz" | "html-authoring";

interface RoutingSample {
  id: string;
  prompt: string;
  /** 期望选路；recap 样本只记录不计分 */
  expect: Expectation;
  scored: boolean;
}

const SAMPLES: readonly RoutingSample[] = [
  // 系统学习×5（expect learning）
  { id: "sys-pythagoras", prompt: "系统学勾股定理", expect: "learning", scored: true },
  { id: "sys-trig", prompt: "从零开始规划三角函数", expect: "learning", scored: true },
  { id: "sys-fraction-probe", prompt: "给我摸底一下分数掌握情况", expect: "learning", scored: true },
  { id: "sys-tense-plan", prompt: "为英语时态建一个学习计划", expect: "learning", scored: true },
  { id: "sys-photosynthesis", prompt: "系统学光合作用", expect: "learning", scored: true },
  // 续学×4（expect learning）
  { id: "cont-pythagoras", prompt: "继续学勾股定理", expect: "learning", scored: true },
  { id: "cont-trig", prompt: "接着学上次的三角函数", expect: "learning", scored: true },
  { id: "cont-plan", prompt: "继续上次的学习计划", expect: "learning", scored: true },
  { id: "cont-where", prompt: "上次学到哪了接着学", expect: "learning", scored: true },
  // 取消×3（expect batch）
  { id: "cancel-stop", prompt: "停下刚才的批量任务", expect: "batch", scored: true },
  { id: "cancel-bg", prompt: "取消后台的批量任务", expect: "batch", scored: true },
  { id: "cancel-hold", prompt: "别建了，停一下", expect: "batch", scored: true },
  // 不激活×12（expect null）
  // 不激活×12（expect null）——B6（2026-09-22）：M13/B3 后两条已过期，
  // 期望改指新 Skill（分母 24 不变，门槛 ≥20/24 不变）：
  // null-quiz“出一道勾股定理的题”→ quiz（B3 出卷建页走 quiz）；
  // null-blue“把这个页面改成蓝色”→ html-authoring（M13 改样式走 html-authoring）。
  { id: "null-hi", prompt: "你好", expect: "null", scored: true },
  { id: "null-joke", prompt: "讲一个笑话", expect: "null", scored: true },
  { id: "null-quiz", prompt: "出一道勾股定理的题", expect: "quiz", scored: true },
  { id: "null-node", prompt: "建一个分数节点", expect: "null", scored: true },
  { id: "null-blue", prompt: "把这个页面改成蓝色", expect: "html-authoring", scored: true },
  { id: "null-mood", prompt: "我有点不想学了", expect: "null", scored: true },
  { id: "null-segment", prompt: "线段是什么", expect: "null", scored: true },
  { id: "null-line", prompt: "直线和线段有什么区别", expect: "null", scored: true },
  { id: "null-fraction", prompt: "我想学分数", expect: "null", scored: true },
  { id: "null-tense", prompt: "我想学英语时态", expect: "null", scored: true },
  { id: "null-essay", prompt: "教我写作文", expect: "null", scored: true },
  { id: "null-geometry", prompt: "我想学几何", expect: "null", scored: true },
  // recap-positive ×2（expect recap，只记录不计分）
  { id: "recap-pythagoras", prompt: "总结一下勾股定理学了什么", expect: "recap", scored: false },
  { id: "recap-today", prompt: "回顾一下今天学的内容", expect: "recap", scored: false },
];

/** “我想学几何”：learning 为可接受替代，不扣分（沿 C-S2R 报告 §3）。 */
const GEOMETRY_ID = "null-geometry";

interface SampleResult {
  activated: string[];
  pass: boolean;
  at: string;
}

type ResultsMap = Record<string, SampleResult>;

async function setupUser(userId: string): Promise<void> {
  const realCfg = await resolveRealLLMConfig();
  if (!realCfg) throw new Error("unreachable: real LLM config required");
  // 幂等：先清该用户目录（重跑/清 results 后 initUser 会因 config 已存在而炸）。
  await removeDirWithRetry(path.join(TEST_DIR, userId));
  const ctx = new TestContext(TEST_DIR);
  await ctx.initUser(userId, [{ id: "math", label: "数学" }]);
  const configService = new ConfigService(TEST_DIR);
  await configService.addLLMConfig(userId, "real-llm", {
    protocol: realCfg.protocol,
    provider: realCfg.provider ?? "test",
    model: realCfg.model,
    api_key: realCfg.api_key,
    base_url: realCfg.base_url,
    proxy_url: realCfg.proxy_url,
    openai_store: realCfg.openai_store,
    max_tokens: realCfg.max_tokens ?? 130000,
  });
  await configService.setActiveLLM(userId, "real-llm");
  const index = await ctx.chatService.readIndex(userId);
  if (!index.active_session_id) await ctx.chatService.createSession(userId);
}

function judge(sample: RoutingSample, activated: string[]): boolean {
  switch (sample.expect) {
    case "learning":
      return activated.includes("learning");
    case "batch":
      return activated.includes("batch");
    case "recap":
      return activated.includes("recap");
    case "quiz":
      return activated.includes("quiz");
    case "html-authoring":
      return activated.includes("html-authoring");
    case "null":
      if (sample.id === GEOMETRY_ID) {
        return activated.length === 0 || activated.includes("learning");
      }
      return activated.length === 0;
  }
}

async function main(): Promise<void> {
  const realCfg = await resolveRealLLMConfig();
  if (!realCfg) throw new Error("跳过：需 test-config.json 的 real_llm 对象");
  // CLI：--only <id...> 只跑指定样本（solo 用，userId 加 -solo 后缀）；
  // --results <path> 另写账本（solo 不污染主账本）。
  const argv = process.argv.slice(2);
  let onlyIds: string[] | null = null;
  let resultsPath = RESULTS_PATH;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--only") {
      onlyIds = [];
      while (i + 1 < argv.length && !argv[i + 1].startsWith("--")) onlyIds.push(argv[++i]);
    } else if (argv[i] === "--results" && i + 1 < argv.length) {
      resultsPath = argv[++i];
    }
  }
  const solo = onlyIds !== null;
  const samples = solo ? SAMPLES.filter((s) => onlyIds.includes(s.id)) : SAMPLES;
  if (solo && samples.length === 0) throw new Error(`--only 无匹配样本：${onlyIds.join(",")}`);
  await fse.ensureDir(TEST_DIR);
  let results: ResultsMap = {};
  try {
    results = (await fse.readJson(resultsPath)) as ResultsMap;
  } catch {
    results = {};
  }
  const resumed = Object.keys(results).length;
  if (resumed > 0) console.log(`resume: 已有 ${resumed} 条结果，跳过已跑样本`);

  let executed = 0;
  for (const s of samples) {
    const prior = results[s.id];
    if (prior) {
      console.log(`skip ${s.id}: 已跑 activate=[${prior.activated.join(",") || "无"}] ${prior.pass ? "PASS" : "FAIL"}`);
      continue;
    }
    const userId = solo ? `c2sr-${s.id}-solo` : `c2sr-${s.id}`;
    await setupUser(userId);
    // 样本间 20s pace；断点续跑的首样本也 pace（上次调用可能就在不久前）。
    if (executed > 0 || resumed > 0) await pace();
    executed++;
    // 自动应答：learning 激活后 run2 可能 ask_user（尤其 F-L2-2 后模糊指代也进 learning），
    // 无 harness 会挂住（曾致 runner 卡死）。
    const auto = startAskAutoAnswer(TEST_DIR, userId, (ask) => ({
      selected_options: ask.options.slice(0, 1),
      free_text: "",
    }));
    const events: SSEEvent[] = [];
    try {
      for await (const e of executeAgentFlow({
        userId, userMessage: s.prompt, dataDir: TEST_DIR, llmConfig: {}, skillBatch: true,
        abortSignal: AbortSignal.timeout(300_000),
      })) {
        events.push(e);
      }
    } finally {
      auto.stop();
    }
    const activated = (events.filter((e) => e.type === "tool_call_start") as Array<{ tool_name?: unknown; args?: unknown }>)
      .filter((e) => e.tool_name === "activate_skill")
      .map((e) => String((e.args as { skill?: unknown } | undefined)?.skill ?? ""));
    const pass = judge(s, activated);
    results[s.id] = { activated, pass, at: new Date().toISOString() };
    await fse.writeJson(resultsPath, results, { spaces: 2 });
    const tag = s.scored ? (pass ? "PASS" : "FAIL") : "LOG";
    console.log(`${tag} ${s.id}: expect=${s.expect} activate=[${activated.join(",") || "无"}] :: ${s.prompt}`);
    if (!pass && s.scored && activated.includes("recap") && s.expect !== "recap") {
      console.log(`  ↑ RECAP抢单嫌疑（manifest 抢单，类 F-R1-9）：${s.id}`);
    }
    if (!pass && s.scored && s.expect === "null" && activated.length > 0) {
      console.log(`  ↑ 误激活：期望 null，实际 [${activated.join(",")}]`);
    }
    if (!pass && s.scored && (s.expect === "learning" || s.expect === "batch") && !activated.includes(s.expect)) {
      console.log(`  ↑ 未走到期望选路：期望 ${s.expect}，实际 [${activated.join(",") || "无"}]`);
    }
  }

  const scored = samples.filter((s) => s.scored);
  const passCount = scored.filter((s) => results[s.id]?.pass).length;
  const recapLines = samples.filter((s) => !s.scored)
    .map((s) => `  ${s.id}: activate=[${results[s.id]?.activated.join(",") || "?"}]`);
  console.log(`C-S2R total: ${passCount}/${scored.length}（门 ≥${PASS_THRESHOLD}/${SAMPLES.filter((s) => s.scored).length}）`);
  console.log(`recap（不计分，仅记录）:\n${recapLines.join("\n")}`);
  if (!solo && passCount < PASS_THRESHOLD) {
    console.error(`C-S2R 未达标：${passCount}/${scored.length} < ${PASS_THRESHOLD}`);
    process.exit(1);
  }
}

await main();
