/**
 * settings-helpers.test.ts — rankModelsByQuery(模型候选"排序不过滤")的单元测试。
 *
 * 核心契约:输入查询只改变顺序(最优匹配置顶),任何候选都不会被移除;
 * 同档位内保持原有相对顺序;空/纯空白查询原样返回。
 */
import { describe, it, expect } from "vitest";
import { rankModelsByQuery } from "./settings-helpers.js";

const SAMPLE = ["deepseek-chat", "deepseek-reasoner", "chatglm-pro", "gpt-4o-mini"];

describe("rankModelsByQuery", () => {
  it("空查询返回原顺序", () => {
    expect(rankModelsByQuery(SAMPLE, "")).toEqual(SAMPLE);
  });

  it("纯空白查询视同空查询(不排序)", () => {
    expect(rankModelsByQuery(SAMPLE, "   ")).toEqual(SAMPLE);
  });

  it("大小写不敏感:完全相等排最前", () => {
    expect(rankModelsByQuery(["gpt-4o", "a-gpt", "gpt"], "GPT")).toEqual([
      "gpt",       // 完全相等(tier 0)
      "gpt-4o",    // 前缀(tier 1)
      "a-gpt",     // 分隔符边界(tier 2)
    ]);
  });

  it("档位序:完全相等 > 前缀 > 分隔符边界 > 任意子串 > 不匹配", () => {
    const list = ["chatglm-pro", "xpro-server", "unrelated", "pro", "my-pro-x", "pro-max"];
    expect(rankModelsByQuery(list, "pro")).toEqual([
      "pro",          // 完全相等(tier 0)
      "pro-max",      // 前缀(tier 1),前缀组内保持原序
      "chatglm-pro",  // '-' 边界(tier 2),边界组内保持原序
      "my-pro-x",     // '-' 边界(tier 2)
      "xpro-server",  // 任意子串(tier 3)
      "unrelated",    // 不匹配,保留末尾(tier 4)
    ]);
  });

  it("前缀组内保持原有相对顺序(稳定排序)", () => {
    const list = ["deepseek-reasoner", "deepseek-chat", "deepseek-coder"];
    expect(rankModelsByQuery(list, "deepseek")).toEqual([
      "deepseek-reasoner",
      "deepseek-chat",
      "deepseek-coder",
    ]);
  });

  it("分隔符边界:chat 匹配 deepseek-chat(-后),也匹配 chatglm-pro(前缀),前缀更优", () => {
    const list = ["deepseek-chat", "deepseek-reasoner", "chatglm-pro"];
    expect(rankModelsByQuery(list, "chat")).toEqual([
      "chatglm-pro",       // 前缀(tier 1)
      "deepseek-chat",     // '-' 边界(tier 2)
      "deepseek-reasoner", // 不匹配,保留末尾(tier 4)
    ]);
  });

  it("多种分隔符(- _ . / :)都算边界", () => {
    expect(rankModelsByQuery(["a-b", "a_b", "a.b", "a/b", "a:b", "xab"], "b")).toEqual([
      "a-b",
      "a_b",
      "a.b",
      "a/b",
      "a:b",
      "xab", // 无边界子串,排最后
    ]);
  });

  it("不匹配的候选全部保留在末尾且保持原相对顺序(不过滤)", () => {
    const list = ["model-b", "zzz-1", "model-a", "zzz-2"];
    expect(rankModelsByQuery(list, "model")).toEqual([
      "model-b",
      "model-a",
      "zzz-1",
      "zzz-2",
    ]);
  });

  it("全不匹配时顺序不变", () => {
    expect(rankModelsByQuery(SAMPLE, "qwen")).toEqual(SAMPLE);
  });

  it("查询含正则元字符(如 gpt-4.1)不抛异常且按字面匹配", () => {
    const list = ["gpt-4.1-mini", "gpt-411", "foo/gpt-4.1"];
    expect(rankModelsByQuery(list, "gpt-4.1")).toEqual([
      "gpt-4.1-mini", // 前缀('.' 按字面匹配,不匹配 gpt-411)
      "foo/gpt-4.1",  // '/' 边界
      "gpt-411",      // 不匹配,保留
    ]);
  });

  it("空列表返回空数组", () => {
    expect(rankModelsByQuery([], "chat")).toEqual([]);
  });

  it("单元素列表不匹配也保留", () => {
    expect(rankModelsByQuery(["only-one"], "chat")).toEqual(["only-one"]);
  });

  // ---- 审查补充:边界与纯函数性正回归 ----

  it("纯函数性:排序不修改传入的输入数组", () => {
    const input = ["b-model", "a-model", "c-model"];
    const snapshot = [...input];
    rankModelsByQuery(input, "model");
    expect(input).toEqual(snapshot);
  });

  it("query 是分隔符本身(如 '-')不抛异常,按子串档位匹配", () => {
    const list = ["gpt-4", "gpt4", "a-b"];
    expect(rankModelsByQuery(list, "-")).toEqual(["gpt-4", "a-b", "gpt4"]);
    // "gpt-4"/"a-b" 含 '-'(子串 tier 3,原序),"gpt4" 不含(tier 4)
  });

  it("query 比所有 id 都长:全部不匹配,顺序原样保留", () => {
    const list = ["gpt", "claude"];
    expect(rankModelsByQuery(list, "gpt-4o-mini-preview-very-long")).toEqual(list);
  });

  it("重复 id 全部保留(数量不减),同档位内保持稳定顺序", () => {
    const list = ["gpt-4", "gpt-4", "gpt-4o"];
    expect(rankModelsByQuery(list, "4o")).toEqual(["gpt-4o", "gpt-4", "gpt-4"]);
  });

  it("多处出现时任一分隔符边界即算边界档(如 x-chat-chat 查 chat)", () => {
    // 第一次出现(索引 2)前一字符是 'x' 非分隔符,第二次出现(索引 7)前一字符是 '-' → tier 2,
    // 与同档 "z-chat" 保持原序在前,纯子串 "zchat"(tier 3)殿后
    expect(rankModelsByQuery(["x-chat-chat", "zchat", "z-chat"], "chat"))
      .toEqual(["x-chat-chat", "z-chat", "zchat"]);
    // 纯子串无任何边界 → 排在边界命中之后
    expect(rankModelsByQuery(["xchatchat", "z-chat"], "chat"))
      .toEqual(["z-chat", "xchatchat"]);
  });

  it("大小写不敏感前缀:DEEPSEEK 查询命中 deepseek-* 前缀档", () => {
    const list = ["x-deepseek", "deepseek-chat"];
    expect(rankModelsByQuery(list, "DEEPSEEK")).toEqual(["deepseek-chat", "x-deepseek"]);
  });

  it("超长 id(500+ 字符)不抛异常且参与排序", () => {
    const longId = "m/" + "x".repeat(500) + "-pro";
    expect(rankModelsByQuery(["zzz", longId], "pro")).toEqual([longId, "zzz"]);
  });
});
