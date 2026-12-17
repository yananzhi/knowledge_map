import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { safeFilenameSegment } from "./filename.js";

/**
 * 下载文件名净化：前后端共用的唯一契约（后端 `routes/share.ts` 写
 * `Content-Disposition`，前端 `LearningPlanPanel` 写 `a.download`）。
 * 这条契约破了会同时踩两个坑：非法响应头让后端 500，非法 `a.download` 让浏览器写出越界路径。
 */
describe("safeFilenameSegment", () => {
  it("常规 plan id 原样通过（不误伤真实用法的文件名）", () => {
    assert.equal(safeFilenameSegment("plan-abc123-def"), "plan-abc123-def");
    assert.equal(safeFilenameSegment("plan_1.2-3"), "plan_1.2-3");
  });

  it("双引号被替换（否则 Content-Disposition 的 quoted-string 被提前闭合）", () => {
    assert.equal(safeFilenameSegment('we"ird'), "we_ird");
  });

  it("CR/LF/制表符被替换（否则 Node 拒绝该响应头值，整个导出变 500）", () => {
    assert.equal(safeFilenameSegment("a\r\nb"), "a__b");
    assert.equal(safeFilenameSegment("a\tb"), "a_b");
  });

  it("路径分隔符被替换（否则浏览器可能写到目录外）", () => {
    assert.equal(safeFilenameSegment("../evil/plan"), ".._evil_plan");
    assert.equal(safeFilenameSegment("..\\win\\plan"), ".._win_plan");
    assert.equal(safeFilenameSegment("/abs"), "_abs");
  });

  it("非 ASCII（中文/emoji）被替换——文件名不因语言环境而变", () => {
    assert.equal(safeFilenameSegment("勾股定理"), "____");
    // emoji 是代理对（两个 UTF-16 码元）；带 u 标志按一个字符替换，只出一个下划线
    assert.equal(safeFilenameSegment("plan-📐"), "plan-_");
  });

  it("空串保持空串（调用方拼接后缀，不会变成下划线）", () => {
    assert.equal(safeFilenameSegment(""), "");
  });

  it("幂等：净化结果再净化不变", () => {
    const once = safeFilenameSegment('a"b/c\nd');
    assert.equal(safeFilenameSegment(once), once);
  });
});
