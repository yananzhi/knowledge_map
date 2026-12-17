import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { hashAssembly } from "./assembly-hash.js";

const SYS = "SYS-v1";
const TOOLS_REV = {
  b: { description: "B", inputSchema: { type: "object" }, execute: () => {} },
  a: { description: "A", inputSchema: { type: "object" }, execute: () => {} },
};
const MSGS = [{ role: "user", content: "hi", ts: "2099-01-01T00:00:00.000Z" }];

/**
 * 金标（O5）：三元组锁死"分隔符是裸 NUL"这一运行期事实。
 * 源码里把裸 NUL 写成 `\u0000` 转义后，本金标必须逐位不变；若有人换成 `\u0001` 等其它
 * 分隔符，这里会红——那会让此后所有新 trace 的 assembly hash 与历史断档（M1 跨日对比失真）。
 */
const GOLDEN = {
  systemHash: "082ad5a17d571d3af193e75c298cfdec9efa827b41b85aab6743d43eaa982133",
  toolsHash: "78198f3dad6f99af31c0216e234d10a64f65cd969af685706f828733e9b52506",
  prefixHash: "0e198e2c3047aadd43acee3ca56d023d8d2c2e8e34ce16626694c2d6459f92e1",
};

describe("assembly-hash: hashAssembly", () => {
  it("TC3: 同输入两次一致", () => {
    const h1 = hashAssembly({ system: SYS, tools: TOOLS_REV, messages: MSGS });
    const h2 = hashAssembly({ system: SYS, tools: TOOLS_REV, messages: MSGS });
    assert.deepEqual(h1, h2);
    assert.equal(h1.systemHash.length, 64);
    assert.equal(h1.prefixHash.length, 64);
  });

  it("TC3: system 改一字则 systemHash+prefixHash 变、toolsHash 不变", () => {
    const h1 = hashAssembly({ system: SYS, tools: TOOLS_REV, messages: MSGS });
    const h2 = hashAssembly({ system: "SYS-v2", tools: TOOLS_REV, messages: MSGS });
    assert.notEqual(h1.systemHash, h2.systemHash);
    assert.equal(h1.toolsHash, h2.toolsHash);
    assert.notEqual(h1.prefixHash, h2.prefixHash);
  });

  it("TC3: tools 反序插入 toolsHash 不变", () => {
    const h1 = hashAssembly({ system: SYS, tools: TOOLS_REV, messages: MSGS });
    const h2 = hashAssembly({
      system: SYS,
      tools: {
        a: { description: "A", inputSchema: { type: "object" }, execute: () => {} },
        b: { description: "B", inputSchema: { type: "object" }, execute: () => {} },
      },
      messages: MSGS,
    });
    assert.equal(h1.toolsHash, h2.toolsHash);
  });

  it("TC3: messages 仅改 ts 则三元组全不变", () => {
    const h1 = hashAssembly({ system: SYS, tools: TOOLS_REV, messages: MSGS });
    const h2 = hashAssembly({
      system: SYS,
      tools: TOOLS_REV,
      messages: [{ role: "user", content: "hi", ts: "1999-12-31T00:00:00.000Z" }],
    });
    assert.deepEqual(h1, h2);
  });

  it("TC3: inputSchema 不同 key 序 toolsHash 不变", () => {
    const h1 = hashAssembly({
      system: SYS,
      tools: { a: { description: "A", inputSchema: { b: 1, a: 2 } } },
      messages: MSGS,
    });
    const h2 = hashAssembly({
      system: SYS,
      tools: { a: { description: "A", inputSchema: { a: 2, b: 1 } } },
      messages: MSGS,
    });
    assert.equal(h1.toolsHash, h2.toolsHash);
  });

  it("TC3b: 同名同描述、仅 inputSchema 改字段 ⇒ toolsHash 变（S1/T13 复现）", () => {
    const before = {
      t: { description: "同一描述", inputSchema: { type: "object", properties: { a: { type: "string" } } } },
    };
    const after = {
      t: { description: "同一描述", inputSchema: { type: "object", properties: { a: { type: "number" } } } },
    };
    const h1 = hashAssembly({ system: SYS, tools: before, messages: MSGS });
    const h2 = hashAssembly({ system: SYS, tools: after, messages: MSGS });
    assert.notEqual(h1.toolsHash, h2.toolsHash, "inputSchema 变更必须改变 toolsHash");
    assert.notEqual(h1.prefixHash, h2.prefixHash, "prefixHash 随 toolsHash 变");
    assert.equal(h1.systemHash, h2.systemHash, "system 未动，systemHash 不变");
  });

  it("TC3c: 仅 inputSchema 内的属性 description 改一字 ⇒ toolsHash 变", () => {
    const before = {
      t: { description: "D", inputSchema: { type: "object", properties: { a: { type: "string", description: "旧" } } } },
    };
    const after = {
      t: { description: "D", inputSchema: { type: "object", properties: { a: { type: "string", description: "新" } } } },
    };
    assert.notEqual(
      hashAssembly({ system: SYS, tools: before, messages: MSGS }).toolsHash,
      hashAssembly({ system: SYS, tools: after, messages: MSGS }).toolsHash,
    );
  });

  it("TC3d: 仅改 execute/readOnly/silent/mapDirty 等非投影字段 ⇒ toolsHash 不变", () => {
    const base = {
      t: { description: "D", inputSchema: { type: "object" }, execute: () => {} },
    };
    const meta = {
      t: { description: "D", inputSchema: { type: "object" }, execute: async () => ({ success: true }), readOnly: true, silent: true, mapDirty: true },
    };
    assert.equal(
      hashAssembly({ system: SYS, tools: base, messages: MSGS }).toolsHash,
      hashAssembly({ system: SYS, tools: meta, messages: MSGS }).toolsHash,
    );
  });

  it("O5: 固定输入的三元组等于金标（分隔符变更即红）", () => {
    assert.deepEqual(hashAssembly({ system: SYS, tools: TOOLS_REV, messages: MSGS }), GOLDEN);
  });

  it("B1: null/undefined 输入 → 空默认（与空字面等价，不抛错）", () => {
    const emptied = hashAssembly({ system: "", tools: {}, messages: [] });
    assert.deepEqual(
      hashAssembly({ system: null, tools: null, messages: null }),
      emptied,
      "null 输入应回落空默认",
    );
    assert.deepEqual(
      hashAssembly({ system: undefined, tools: undefined, messages: undefined }),
      emptied,
      "undefined 输入应回落空默认",
    );
  });

  it("O5: 源文件是纯文本——不得含裸 NUL 字节（否则 git/编辑器判 binary）", async () => {
    const source = await fsp.readFile(fileURLToPath(new URL("./assembly-hash.ts", import.meta.url)));
    assert.equal(
      source.includes(0),
      false,
      "assembly-hash.ts 含裸 NUL 字节；应用 \\u0000 转义（运行期字符串相同，文件回到纯文本）",
    );
  });
});
