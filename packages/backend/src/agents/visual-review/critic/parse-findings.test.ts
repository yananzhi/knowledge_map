/**
 * parse-findings.test.ts — S2.3：findings JSON 容错解析。
 *
 * 覆盖 D5（8 个取值）+ JSON 提取的边界。全部纯函数，零依赖、极快。
 * 可进 smoke manifest。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_KIND_FALLBACK,
  DEFAULT_SEVERITY_FALLBACK,
  MAX_FINDINGS,
  extractJsonObject,
  normalizeFinding,
  parseFindings,
  scanBalancedObject,
  scanBalancedObjects,
} from "./parse-findings.js";

/** 一条合法的 finding。 */
const validFinding = {
  target: "anim-a",
  severity: "high",
  kind: "geometry",
  observed: "折射角明显大于入射角",
  expected: "折射角应小于入射角",
  suggestion: "把折射光线的角度改小",
};

describe("parse-findings / extractJsonObject", () => {
  it("裸 JSON 对象", () => {
    assert.deepEqual(extractJsonObject('{"a":1}'), { a: 1 });
  });

  it("剥 ```json 围栏", () => {
    assert.deepEqual(extractJsonObject('前言\n```json\n{"a":1}\n```\n后记'), { a: 1 });
  });

  it("剥无语言标注的 ``` 围栏", () => {
    assert.deepEqual(extractJsonObject('```\n{"a":1}\n```'), { a: 1 });
  });

  it("前后有废话时提取首个 JSON 对象", () => {
    assert.deepEqual(extractJsonObject('好的，这是我的审核结果：{"a":1} 希望有帮助'), { a: 1 });
  });

  it("【边界】字符串里含 } 不会截断", () => {
    assert.deepEqual(extractJsonObject('{"observed":"看到 } 这个符号"}'), { observed: "看到 } 这个符号" });
  });

  it("【边界】字符串里的转义引号不会打乱配对", () => {
    const text = '{"observed":"他说 \\"不对\\""}';
    assert.deepEqual(extractJsonObject(text), { observed: '他说 "不对"' });
  });

  it("【边界】多个对象时只取第一个", () => {
    assert.deepEqual(extractJsonObject('{"a":1}{"b":2}'), { a: 1 });
  });

  it("【关键】截断的 JSON → null（不抛）", () => {
    assert.equal(extractJsonObject('{"verdict":"issues","findings":[{"target":"a"'), null);
  });

  it("数组不是对象 → null", () => {
    assert.equal(extractJsonObject("[1,2,3]"), null);
  });

  it("没有花括号 → null", () => {
    assert.equal(extractJsonObject("完全没有 JSON"), null);
  });

  it("scanBalancedObject 对未闭合返回 null（整段没有平衡对象时）", () => {
    assert.equal(scanBalancedObject("{ { "), null);
    assert.equal(scanBalancedObject("完全没有花括号"), null);
  });

  it("【审查修复 A3】未闭合的外层不吞掉内层平衡对象（改为逐个起点重试）", () => {
    // 旧实现在第一个 `{` 不闭合时直接 break，会把后面独立的平衡对象一起吞掉
    assert.equal(scanBalancedObject("{ { }"), "{ }");
    assert.deepEqual(scanBalancedObjects('{占位 未闭合\n{"verdict":"issues"}'), ['{"verdict":"issues"}']);
  });
});

describe("parse-findings / normalizeFinding", () => {
  it("合法条目原样保留", () => {
    const notes: string[] = [];
    const f = normalizeFinding(validFinding, 0, notes);
    assert.ok(f !== null);
    assert.equal(f!.target, "anim-a");
    assert.equal(f!.severity, "high");
    assert.equal(f!.kind, "geometry");
    assert.deepEqual(notes, []);
  });

  it("【关键】缺 observed/expected/suggestion 任一 → 丢弃并记 note（对修复者无用）", () => {
    for (const missing of ["observed", "expected", "suggestion"] as const) {
      const notes: string[] = [];
      const o = { ...validFinding } as Record<string, unknown>;
      delete o[missing];
      const f = normalizeFinding(o, 3, notes);
      assert.equal(f, null, `缺 ${missing} 应丢弃`);
      assert.ok(notes.some((n) => n.includes(missing) && n.includes("findings[3]")));
    }
  });

  it("target 缺失 → 归为 __fullpage__", () => {
    const notes: string[] = [];
    const o = { ...validFinding } as Record<string, unknown>;
    delete o.target;
    const f = normalizeFinding(o, 0, notes);
    assert.equal(f!.target, "__fullpage__");
  });

  it("【容错】severity 非法 → 回落默认并记 note，不丢整条", () => {
    const notes: string[] = [];
    const f = normalizeFinding({ ...validFinding, severity: "critical" }, 0, notes);
    assert.ok(f !== null, "非法 severity 不应导致丢弃");
    assert.equal(f!.severity, DEFAULT_SEVERITY_FALLBACK);
    assert.ok(notes.some((n) => n.includes("severity")));
  });

  it("【容错】kind 非法 → 回落默认并记 note", () => {
    const notes: string[] = [];
    const f = normalizeFinding({ ...validFinding, kind: "weird" }, 0, notes);
    assert.equal(f!.kind, DEFAULT_KIND_FALLBACK);
    assert.ok(notes.some((n) => n.includes("kind")));
  });

  it("非对象条目 → 丢弃 + note", () => {
    const notes: string[] = [];
    assert.equal(normalizeFinding("字符串", 1, notes), null);
    assert.equal(normalizeFinding(null, 1, notes), null);
    assert.equal(normalizeFinding([1], 1, notes), null);
    assert.equal(notes.length, 3);
  });

  it("可选字段 intentClause / frameIndex 只在合法时带上", () => {
    const withOpts = normalizeFinding(
      { ...validFinding, intentClause: "折射角小于入射角", frameIndex: 2 },
      0,
      [],
    );
    assert.equal(withOpts!.intentClause, "折射角小于入射角");
    assert.equal(withOpts!.frameIndex, 2);

    const badFrame = normalizeFinding({ ...validFinding, frameIndex: -1 }, 0, []);
    assert.equal(badFrame!.frameIndex, undefined, "负数帧号应被丢弃");
    const floatFrame = normalizeFinding({ ...validFinding, frameIndex: 1.5 }, 0, []);
    assert.equal(floatFrame!.frameIndex, undefined, "非整数帧号应被丢弃");
  });

  it("未知字段被忽略（不报错、不进入结果）", () => {
    const f = normalizeFinding({ ...validFinding, extra: "x", confidence: 0.9 }, 0, []);
    assert.ok(f !== null);
    assert.equal("extra" in f!, false);
  });
});

describe("parse-findings / parseFindings 归一", () => {
  it("pass + 空 findings → pass", () => {
    const r = parseFindings('{"verdict":"pass","findings":[]}');
    assert.equal(r.verdict, "pass");
    assert.deepEqual(r.findings, []);
  });

  it("issues + 有 findings → issues", () => {
    const r = parseFindings(JSON.stringify({ verdict: "issues", findings: [validFinding] }));
    assert.equal(r.verdict, "issues");
    assert.equal(r.findings.length, 1);
  });

  it("【自相矛盾①】issues + 空 findings → 降级为 pass（不凭空造问题）", () => {
    const r = parseFindings('{"verdict":"issues","findings":[]}');
    assert.equal(r.verdict, "pass");
    assert.ok(r.notes.some((n) => n.includes("降级")));
  });

  it("【自相矛盾②】pass + 有 findings → 上调为 issues（有具体问题以问题为准）", () => {
    const r = parseFindings(JSON.stringify({ verdict: "pass", findings: [validFinding] }));
    assert.equal(r.verdict, "issues");
    assert.ok(r.notes.some((n) => n.includes("上调")));
  });

  it("verdict 非法 → 按 findings 数量推断", () => {
    const noFindings = parseFindings('{"verdict":"maybe","findings":[]}');
    assert.equal(noFindings.verdict, "pass");
    const withFindings = parseFindings(JSON.stringify({ verdict: 42, findings: [validFinding] }));
    assert.equal(withFindings.verdict, "issues");
  });

  it("verdict 缺失 → 按 findings 数量推断", () => {
    assert.equal(parseFindings('{"findings":[]}').verdict, "pass");
    assert.equal(
      parseFindings(JSON.stringify({ findings: [validFinding] })).verdict,
      "issues",
    );
  });

  it("【关键】非 JSON 文本 → verdict:error 且**保留原文**（不抛）", () => {
    const raw = "我觉得这个页面看起来还行，没什么大问题。";
    const r = parseFindings(raw);
    assert.equal(r.verdict, "error");
    assert.deepEqual(r.findings, []);
    assert.equal(r.rawText, raw);
    assert.ok(r.notes.length > 0);
  });

  it("【关键】截断的 JSON → verdict:error（推理模型 token 耗尽时会这样）", () => {
    const r = parseFindings('{"verdict":"issues","findings":[{"target":"a","observed":"看');
    assert.equal(r.verdict, "error");
    assert.equal(r.rawText.length > 0, true);
  });

  it("findings 不是数组 → 视为空 + note", () => {
    const r = parseFindings('{"verdict":"issues","findings":"none"}');
    assert.deepEqual(r.findings, []);
    assert.ok(r.notes.some((n) => n.includes("不是数组")));
  });

  it("findings 缺失 → 视为空", () => {
    const r = parseFindings('{"verdict":"pass"}');
    assert.deepEqual(r.findings, []);
    assert.equal(r.verdict, "pass");
  });

  it("【边界】findings 超过上限 → 截断 + note", () => {
    const many = Array.from({ length: MAX_FINDINGS + 5 }, (_, i) => ({
      ...validFinding,
      target: `t${i}`,
    }));
    const r = parseFindings(JSON.stringify({ verdict: "issues", findings: many }));
    assert.equal(r.findings.length, MAX_FINDINGS);
    assert.ok(r.notes.some((n) => n.includes("上限")));
  });

  it("坏条目与好条目混合 → 保留好的，坏的记 note", () => {
    const r = parseFindings(
      JSON.stringify({
        verdict: "issues",
        findings: [validFinding, { target: "b" }, { ...validFinding, severity: "???" }],
      }),
    );
    assert.equal(r.findings.length, 2, "缺必填的那条被丢，非法 severity 的那条保留");
    assert.ok(r.notes.some((n) => n.includes("已丢弃")));
  });

  it("summary 进 notes（便于排查模型判断依据）", () => {
    const r = parseFindings('{"verdict":"pass","findings":[],"summary":"页面正常"}');
    assert.ok(r.notes.some((n) => n.includes("页面正常")));
  });

  it("重复解析同一文本结果一致（幂等）", () => {
    const raw = JSON.stringify({ verdict: "issues", findings: [validFinding] });
    assert.deepEqual(parseFindings(raw), parseFindings(raw));
  });
});
