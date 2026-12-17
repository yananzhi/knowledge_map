import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import os from "node:os";
import path from "node:path";
import {
  computeHeaderHash,
  computePromptTextHash,
  buildToolSchemaSidecar,
  verifyHeaderSidecars,
  exportHeaderSidecars,
  HeaderDriftError,
  SYSTEM_PROMPT_SIDECAR,
  TOOL_SCHEMAS_SIDECAR,
} from "./header-sidecar.js";

const TOOLS = {
  b_tool: { description: "B", inputSchema: { type: "object", properties: { x: { type: "string" } } } },
  a_tool: { description: "A", inputSchema: { type: "object", properties: {} } },
};

describe("header hashes (P1-5)", () => {
  it("header_hash：同工具集稳定；description 改不动它", () => {
    const h1 = computeHeaderHash(TOOLS);
    assert.ok(h1.startsWith("sha256:"));
    const renamed = {
      ...TOOLS,
      a_tool: { description: "A-CHANGED", inputSchema: TOOLS.a_tool.inputSchema },
    };
    assert.equal(computeHeaderHash(renamed), h1, "纯文案改动不得使回放判死");
  });

  it("header_hash：inputSchema 改 / 工具增删 → 变（判死，需重录）", () => {
    const h1 = computeHeaderHash(TOOLS);
    const schemaChanged = {
      ...TOOLS,
      a_tool: { description: "A", inputSchema: { type: "object", properties: { y: { type: "number" } } } },
    };
    assert.notEqual(computeHeaderHash(schemaChanged), h1);
    const { a_tool: _drop, ...removed } = TOOLS;
    assert.notEqual(computeHeaderHash(removed), h1);
    assert.notEqual(
      computeHeaderHash({ ...TOOLS, c_tool: { description: "C", inputSchema: null } }),
      h1,
    );
  });

  it("header_hash：与顺序无关（sorted 投影）", () => {
    assert.equal(
      computeHeaderHash(TOOLS),
      computeHeaderHash({ a_tool: TOOLS.a_tool, b_tool: TOOLS.b_tool }),
    );
  });

  it("prompt_text_hash：文本一字之差即变", () => {
    assert.notEqual(computePromptTextHash("SYS"), computePromptTextHash("SYS "));
    assert.equal(computePromptTextHash("SYS"), computePromptTextHash("SYS"));
  });

  it("buildToolSchemaSidecar：按名排序 + description 缺失给空串", () => {
    const out = buildToolSchemaSidecar({ b: {}, a: { description: "x", inputSchema: 1 } } as never);
    assert.deepEqual(out.map((e) => e.name), ["a", "b"]);
    assert.equal(out[1].description, "");
  });
});

describe("verify/exportHeaderSidecars (P1-5)", () => {
  let dir: string;
  const current = { systemPrompt: "SYS v1\nline2", toolSchemas: buildToolSchemaSidecar(TOOLS) };

  beforeEach(async () => {
    dir = await fse.mkdtemp(path.join(os.tmpdir(), "sidecar-"));
  });
  afterEach(async () => {
    await fse.remove(dir);
  });

  it("无 sidecar → verified=false（非试点跳过，老行为不变）", async () => {
    const res = await verifyHeaderSidecars(dir, current);
    assert.equal(res.verified, false);
    assert.deepEqual(res.drifts, []);
  });

  it("一致 → verified 且无 drift", async () => {
    await exportHeaderSidecars(dir, current);
    const res = await verifyHeaderSidecars(dir, current);
    assert.equal(res.verified, true);
    assert.deepEqual(res.drifts, []);
  });

  it("system 文本差一行 → drift 指到行号", async () => {
    await exportHeaderSidecars(dir, current);
    const res = await verifyHeaderSidecars(dir, { ...current, systemPrompt: "SYS v1\nline2-CHANGED" });
    assert.equal(res.verified, true);
    assert.equal(res.drifts.length, 1);
    assert.equal(res.drifts[0].file, SYSTEM_PROMPT_SIDECAR);
    assert.ok(res.drifts[0].summary.includes("L2"), `摘要应指到行号，实际: ${res.drifts[0].summary.slice(0, 100)}`);
  });

  it("工具增删改 → drift 逐项列出", async () => {
    await exportHeaderSidecars(dir, current);
    const changed = buildToolSchemaSidecar({
      ...TOOLS,
      c_tool: { description: "C", inputSchema: null },
      a_tool: { description: "A2", inputSchema: TOOLS.a_tool.inputSchema },
    });
    const res = await verifyHeaderSidecars(dir, { ...current, toolSchemas: changed });
    assert.equal(res.drifts.length, 1);
    assert.equal(res.drifts[0].file, TOOL_SCHEMAS_SIDECAR);
    assert.ok(res.drifts[0].summary.includes("+tool c_tool"));
    assert.ok(res.drifts[0].summary.includes("~tool a_tool"));
  });

  it("sidecar JSON 损坏 → drift（不抛裸错）", async () => {
    await exportHeaderSidecars(dir, current);
    await fse.writeFile(path.join(dir, TOOL_SCHEMAS_SIDECAR), "{broken", "utf-8");
    const res = await verifyHeaderSidecars(dir, current);
    assert.equal(res.drifts.length, 1);
    assert.ok(res.drifts[0].summary.includes("解析失败"));
  });

  it("HeaderDriftError：消息含 caseId + 文件名 + 处理指引", () => {
    const err = new HeaderDriftError("02-x", [{ file: SYSTEM_PROMPT_SIDECAR, summary: "L2" }]);
    assert.ok(err.message.includes("02-x"));
    assert.ok(err.message.includes(SYSTEM_PROMPT_SIDECAR));
    assert.ok(err.message.includes("test:real:refresh"));
    assert.equal(err.name, "HeaderDriftError");
  });
});
