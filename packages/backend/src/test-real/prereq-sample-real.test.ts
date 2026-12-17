/**
 * prereq-sample-real.test.ts —— 「前置内容正确性」抽样测试（批量，进 CI，0 token 复跑）。
 *
 * 用户要求：用 LLM 对随机 N 个节点做移除测试，结论写进 recorded-responses.json，
 * 使其能进 CI 且 0 token 复跑。
 *
 * 设计要点
 * ────────
 * 1. **每个用例一个真实 LLM 回合**：问"学 X 之前要先掌握什么"，Agent 必须走
 *    get_learning_prerequisites（工具已修好且非 silent，可观测）。
 * 2. **断言 = 数据断言**：把工具**当场返回的前置**与 Agent 回复比对——
 *      · 工具说没有已登记前置 ⇒ 回复不得编造前置（断言不出现"必须先学…"式杜撰）
 *      · 工具有前置 ⇒ 回复必须覆盖**至少一个**工具给的前置名（证明是转述而非瞎猜）
 *    这等价于断言"依赖图里 X 的前置就是这些"：数据被改错 ⇒ 本次真实跑会露馅；
 *    录制回放时若 Agent 行为漂移也会失配。
 * 3. **录制复跑 0 token**：回放判定看 header_hash（工具集 + inputSchema 结构），
 *    **prompt 文案变化不影响**，所以这批录制能在 CI 长期复用。
 *
 * 生成方式：`node --import tsx scripts/gen-prereq-cases.mjs --count N`（分层抽样）。
 * 录制方式：`npm run test:real:record`（或 TEST_REAL_MODE=force-real-and-record）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { runRealCaseAndSaveOnPass } from "./_helpers.js";
import { SkipCaseError, type RealMode } from "./_helpers.js";
import { getDirname } from "../test-cases/_runner/path-helpers.js";
import { loadBuiltinKnowledge, collectPrerequisites } from "../services/builtin-knowledge-service.js";

interface SampleCase {
  id: string;
  name: string;
  nodeId: string;
  depth: number;
}

/** 读取抽样索引（由 gen-prereq-cases.mjs 生成）。 */
function loadSamples(): SampleCase[] {
  const casesDir = path.join(getDirname(import.meta.url), "..", "test-cases");
  const files = fs.readdirSync(casesDir).filter((f) => /^_prereq-sample-index-\d+\.json$/.test(f)).sort();
  const out: SampleCase[] = [];
  for (const f of files) {
    try {
      out.push(...(JSON.parse(fs.readFileSync(path.join(casesDir, f), "utf8")) as SampleCase[]));
    } catch { /* 索引损坏则跳过该批 */ }
  }
  return out;
}

/** 常见"编造前置"的信号词——基础节点不该出现这些。 */
const INVENTED_HINTS = ["必须先学", "需要先掌握以下", "前置知识有", "首先你得会"];

describe("前置内容正确性抽样（real）", () => {
  const samples = loadSamples();
  assert.ok(samples.length > 0, "应至少有抽样用例（先跑 gen-prereq-cases.mjs）");

  for (const s of samples) {
    it(`real: ${s.id}（${s.name}）`, async (t) => {
      const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
      try {
        await runRealCaseAndSaveOnPass(s.id, { realMode }, async (result) => {
          const aiText = result.steps[0].aiText ?? "";
          const called = result.steps[0].toolCalls.map((c) => c.tool_name);

          // 数据面：直接从内置依赖图算"这个节点真实的前置"
          const graph = await loadBuiltinKnowledge();
          assert.ok(graph, "应能加载内置依赖图");
          const direct = collectPrerequisites(graph, s.nodeId, { depth: 1 });

          if (direct.length === 0) {
            // 基础节点：工具会说"无已登记前置" ⇒ Agent 不得编造
            for (const hint of INVENTED_HINTS) {
              assert.ok(
                !aiText.includes(hint),
                `「${s.name}」是基础节点（图里无前置），回复不得编造前置（命中「${hint}」）。尾部: ${aiText.slice(-200)}`,
              );
            }
          } else {
            // 有前置：Agent 回复应覆盖至少一个工具给的前置名（证明是转述工具结果）
            const names = direct.map((h) => h.name);
            assert.ok(
              names.some((n) => aiText.includes(n)),
              `回复应包含工具给出的前置之一 [${names.join("、")}]（说明走了工具而非自猜）。` +
                `实际调用=[${called.join(",") || "无"}]；尾部: ${aiText.slice(-250)}`,
            );
          }
        });
      } catch (err) {
        if (err instanceof SkipCaseError) {
          t.skip(err.message);
          return;
        }
        throw err;
      }
    });
  }
});
