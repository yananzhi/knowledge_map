import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { streamText } from "ai";
import { createModel } from "../services/llm/llm.js";
import { getDirname } from "../test-cases/_runner/path-helpers.js";

// M0 cache probe: P1-chat (deepseek-v4.1-flash, openai protocol) +
// P1-resp (muse-spark-1.3, openai-responses), same-prefix two rounds each.
// Configs come from packages/backend/data/default/config.json (llms map).
// Run: LLM_FETCH_DUMP_DIR=<dir> node --import tsx --test src/test-real/m0-cache-probe-real.test.ts
// (cwd = packages/backend). Do NOT commit recordings from this file.
// （2026-09-21 S27 决策：归档声明接受偏差——本探针直连 DEV config，不走 runRealCase/data-test 隔离；m0 spike 结论已出，探针保留现状）

const HERE = getDirname(import.meta.url);
const BACKEND_DIR = path.resolve(HERE, "..", "..");
const DEV_CONFIG = path.join(BACKEND_DIR, "data", "default", "config.json");

const PREFIX =
  "下面是一段关于分数的中文说明，请阅读并记住。分数表示整体中的一部分，由分子和分母组成，" +
  "分数线上方的数叫分子，下方的数叫分母。例如二分之一表示把一个整体平均分成两份、取其中一份。" +
  "分数可以与小数互化：二分之一等于 0.5，四分之三等于 0.75。通分是把异分母分数化成同分母分数，" +
  "方法是找分母的最小公倍数。约分是把分数化成最简形式，方法是同时除以分子分母的最大公约数。" +
  "比较分数大小时，同分母比分子，同分子比分母，异分母先通分再比。请问：把三分之一和二分之一通分后分别是多少？";
const SUFFIX = "用一句话总结上文。";
const SYSTEM = "你是一个面向小学生的AI学习伙伴，用简洁友好的中文回答。";
const MAX_TOKENS = 4096;

interface LegResult {
  leg: string;
  model: string;
  round1: { input: number | null; cacheRead: number | null; output: number | null };
  round2: { input: number | null; cacheRead: number | null; output: number | null };
  usage2raw: unknown;
}

function triple(usage: unknown): LegResult["round1"] {
  const u = usage as Record<string, unknown>;
  const it = u?.inputTokens as unknown;
  let input: number | null = null;
  let cacheRead: number | null = null;
  if (typeof it === "object" && it !== null) {
    const o = it as Record<string, unknown>;
    if (typeof o.total === "number") input = o.total;
    if (typeof o.cacheRead === "number") cacheRead = o.cacheRead;
  } else if (typeof it === "number") {
    input = it;
  }
  if (typeof (u as Record<string, unknown>).cachedInputTokens === "number") {
    cacheRead = (u as Record<string, unknown>).cachedInputTokens as number;
  }
  const ot = u?.outputTokens as unknown;
  const output = typeof ot === "object" && ot !== null
    ? ((ot as Record<string, unknown>).total as number ?? null)
    : (typeof ot === "number" ? ot : null);
  return { input, cacheRead, output };
}

async function runLeg(leg: string, llmConfig: Record<string, unknown>): Promise<LegResult> {
  const model = createModel(llmConfig as never) as never;
  const common = { model, maxOutputTokens: MAX_TOKENS } as const;
  const r1 = streamText({ ...common, system: SYSTEM, messages: [{ role: "user", content: PREFIX }] });
  const text1 = await r1.text;
  const usage1 = await r1.usage;
  assert.ok(text1.length > 0, `${leg} round1 empty text`);
  const r2 = streamText({
    ...common,
    system: SYSTEM,
    messages: [
      { role: "user", content: PREFIX },
      { role: "assistant", content: text1 },
      { role: "user", content: SUFFIX },
    ],
  });
  const text2 = await r2.text;
  const usage2 = await r2.usage;
  assert.ok(text2.length > 0, `${leg} round2 empty text`);
  const t1 = triple(usage1);
  const t2 = triple(usage2);
  console.log(`[${leg}] model=${llmConfig.model} round1=${JSON.stringify(t1)} round2=${JSON.stringify(t2)}`);
  return { leg, model: String(llmConfig.model), round1: t1, round2: t2, usage2raw: usage2 };
}

function verdict(r: LegResult): string {
  const c2 = r.round2.cacheRead;
  if (typeof c2 === "number" && Number.isFinite(c2) && c2 > 0) return "A";
  const i1 = r.round1.input;
  const i2 = r.round2.input;
  if (typeof i1 === "number" && typeof i2 === "number" && i2 < i1 * 0.9) return "A-weak";
  return "B";
}

describe("M0 cache probe (P1-chat + P1-resp + P0 wire dump)", () => {
  it("P1-chat deepseek-v4.1-flash (openai protocol)", async () => {
    const cfg = await fse.readJson(DEV_CONFIG) as { llms: Record<string, Record<string, unknown>> };
    const entry = cfg.llms["OpenCode Go deepseek v4.1 flash"];
    assert.ok(entry, "missing DEV chat config");
    assert.equal(entry.protocol, "openai");
    const r = await runLeg("P1-chat", entry);
    console.log(`[P1-chat] 结论=${verdict(r)}`);
    assert.ok(r.round1.input !== null && r.round2.input !== null, "missing usage numbers");
  });

  it("P1-resp muse-spark-1.3 (openai-responses protocol)", async () => {
    const cfg = await fse.readJson(DEV_CONFIG) as { llms: Record<string, Record<string, unknown>> };
    const entry = cfg.llms["open go muse-spark-1.3-contributor"];
    assert.ok(entry, "missing DEV responses config");
    assert.equal(entry.protocol, "openai-responses");
    const r = await runLeg("P1-resp", entry);
    console.log(`[P1-resp] 结论=${verdict(r)}`);
    assert.ok(r.round1.input !== null && r.round2.input !== null, "missing usage numbers");
  });
});
