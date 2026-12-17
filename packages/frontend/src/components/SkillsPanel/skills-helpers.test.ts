/**
 * skills.test.ts — M10 前端 api 层（TC-M10-22）+ helpers 单测。
 */
import { describe, it, expect, vi } from "vitest";
import {
  apiCreateSkill,
  apiDeleteSkill,
  apiListSkills,
  apiWriteSkill,
  SkillsApiError,
} from "../../services/api/skills.js";
import type { Transport } from "../../services/transport.js";
import {
  buildSkillMarkdown,
  draftKind,
  parseSkillMarkdownLoose,
  validateDraft,
} from "./skills-helpers.js";

/** 记录调用的假 transport。 */
function fakeTransport(result: unknown = {}): { transport: Transport; calls: Array<[string, Record<string, unknown>]> } {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const transport = {
    request: vi.fn(async (channel: string, params: Record<string, unknown>) => {
      calls.push([channel, params]);
      if (result instanceof Error) throw result;
      return result;
    }),
  } as unknown as Transport;
  return { transport, calls };
}

describe("M10 api/skills（TC-M10-22）", () => {
  it("apiListSkills 的 _url 约定（encodeURIComponent）与 channel", async () => {
    const { transport, calls } = fakeTransport({ skills: [], superseded: [], userRootMissing: true });
    await apiListSkills("u 1", transport);
    expect(calls[0][0]).toBe("skills:list");
    expect(calls[0][1]._url).toBe("/api/skills/u%201");
  });

  it("apiCreateSkill：POST + body 只带 title/raw（ID 由服务端生成）", async () => {
    const { transport, calls } = fakeTransport({ name: "greet" });
    await apiCreateSkill("u1", { title: "分数练习", raw: "RAW" }, transport);
    expect(calls[0][1]._method).toBe("POST");
    expect(calls[0][1]._url).toBe("/api/skills/u1");
    expect(calls[0][1].title).toBe("分数练习");
    expect(calls[0][1].name).toBeUndefined();
    expect(calls[0][1].raw).toBe("RAW");
  });

  it("apiWriteSkill：PUT 到 /:name；apiDeleteSkill：DELETE 到 /:name", async () => {
    const { transport, calls } = fakeTransport({});
    await apiWriteSkill("u1", "greet", "RAW", transport);
    await apiDeleteSkill("u1", "greet", transport);
    expect(calls[0][1]._method).toBe("PUT");
    expect(calls[0][1]._url).toBe("/api/skills/u1/greet");
    expect(calls[1][1]._method).toBe("DELETE");
    expect(calls[1][1]._url).toBe("/api/skills/u1/greet");
  });

  it("非 2xx 还原为带状态码与后端文案的 SkillsApiError（409 分流用）", async () => {
    const { transport } = fakeTransport(
      new Error('Request failed: 409 {"error":"Skill \\"batch\\" 已存在","code":"ALREADY_EXISTS"}'),
    );
    await expect(apiCreateSkill("u1", { name: "batch", raw: "x" }, transport)).rejects.toMatchObject({
      status: 409,
      code: "ALREADY_EXISTS",
      message: 'Skill "batch" 已存在',
    });
    await expect(apiCreateSkill("u1", { name: "batch", raw: "x" }, transport)).rejects.toBeInstanceOf(SkillsApiError);
  });

  it("非 JSON 错误体：保留原文，状态码仍解析", async () => {
    const { transport } = fakeTransport(new Error("Request failed: 500 boom"));
    await expect(apiListSkills("u1", transport)).rejects.toMatchObject({ status: 500, message: "boom" });
  });
});

describe("M10 skills-helpers（Skill ID / 展示名分离）", () => {
  it("validateDraft：名称（展示名）不校验格式，中文/空格/emoji 都算合法", () => {
    const base = { id: "", description: "d", instructions: "i" };
    expect(validateDraft({ ...base, title: "" })).toBe("title");
    expect(validateDraft({ ...base, title: "   " })).toBe("title");
    expect(validateDraft({ ...base, title: "分数练习" })).toBeNull();
    expect(validateDraft({ ...base, title: "Fraction Quiz v2! 🎯" })).toBeNull();
    // 旧口径会把这些判成 name 错（kebab 校验）—— 现在都必须放行
    expect(validateDraft({ ...base, title: "Bad Name" })).toBeNull();
  });

  it("validateDraft：长度上限（名称宽松 60）", () => {
    const base = { id: "", description: "d", instructions: "i" };
    expect(validateDraft({ ...base, title: "x".repeat(61) })).toBe("title");
    expect(validateDraft({ ...base, title: "x".repeat(60) })).toBeNull();
    expect(validateDraft({ ...base, title: "ok", description: "x".repeat(501) })).toBe("description");
    expect(validateDraft({ ...base, title: "ok", description: "d", instructions: "x".repeat(8001) })).toBe("instructions");
  });

  it("新建（id 为空）不写 name 行：ID 交给服务端生成并盖章", () => {
    const raw = buildSkillMarkdown({ id: "", title: "分数练习", description: "出题用。", instructions: "## 正文" });
    expect(raw.startsWith("---\ntitle:")).toBe(true);
    expect(raw.includes("\nname:")).toBe(false);
  });

  it("编辑（id 非空）写上既有 ID，满足后端「URL 名 == frontmatter 名」守卫", () => {
    const raw = buildSkillMarkdown({ id: "fraction-quiz", title: "分数练习", description: "d", instructions: "i" });
    expect(raw.includes("\nname: fraction-quiz\n")).toBe(true);
  });

  it("往返一致：中文展示名 + 引号/冒号 + 结尾 ID", () => {
    const draft = { id: "greet", title: "打招呼 🎯", description: '含"引号"与: 冒号', instructions: "## 正文\n第一行" };
    const back = parseSkillMarkdownLoose(buildSkillMarkdown(draft));
    expect(back.id).toBe("greet");
    expect(back.title).toBe("打招呼 🎯");
    expect(back.description).toBe('含"引号"与: 冒号');
    expect(back.instructions).toBe("## 正文\n第一行");
  });

  it("老文件没有 title ⇒ 展示名回落 ID（与后端 skillDisplayName 同口径）", () => {
    const raw = '---\nname: greet\ndescription: "d"\nversion: 1\n---\n正文';
    const back = parseSkillMarkdownLoose(raw);
    expect(back.id).toBe("greet");
    expect(back.title).toBe("greet");
  });

  it("buildSkillMarkdown：CRLF 正文归一为 LF", () => {
    const raw = buildSkillMarkdown({ id: "g", title: "t", description: "d", instructions: "a\r\nb" });
    expect(raw.includes("\r")).toBe(false);
  });
});

describe("S7 skills-helpers（kind：系统/按需）", () => {
  it("draftKind：缺席=on-demand", () => {
    expect(draftKind({ id: "", title: "t", description: "d", instructions: "i" })).toBe("on-demand");
    expect(draftKind({ id: "", title: "t", description: "", instructions: "i", kind: "system" })).toBe("system");
  });

  it("validateDraft：系统不管 description，只卡正文 ≤1000", () => {
    const sys = { id: "", title: "t", description: "", instructions: "i", kind: "system" as const };
    expect(validateDraft(sys)).toBeNull();
    expect(validateDraft({ ...sys, instructions: "" })).toBe("instructions");
    expect(validateDraft({ ...sys, instructions: "x".repeat(1001) })).toBe("instructions");
    expect(validateDraft({ ...sys, instructions: "x".repeat(1000) })).toBeNull();
    expect(validateDraft({ ...sys, title: "" })).toBe("title");
  });

  it("validateDraft：显式 on-demand 与缺席同义", () => {
    const base = { id: "", title: "t", instructions: "i", kind: "on-demand" as const };
    expect(validateDraft({ ...base, description: "" })).toBe("description");
    expect(validateDraft({ ...base, description: "d" })).toBeNull();
  });

  it("buildSkillMarkdown：恒写显式 load 行；系统不写 description 行", () => {
    const sys = buildSkillMarkdown({ id: "", title: "t", description: "草稿残留", instructions: "i", kind: "system" });
    expect(sys).toContain("\nload: system\n");
    expect(sys).not.toContain("description:");
    const dem = buildSkillMarkdown({ id: "", title: "t", description: "d", instructions: "i", kind: "on-demand" });
    expect(dem).toContain("\nload: on-demand\n");
    expect(dem).toContain('description: "d"');
    const legacy = buildSkillMarkdown({ id: "", title: "t", description: "d", instructions: "i" });
    expect(legacy).toContain("\nload: on-demand\n");
  });

  it("parseSkillMarkdownLoose：读 load 行；缺席/非法值宽容为 on-demand", () => {
    expect(parseSkillMarkdownLoose("---\ntitle: t\nload: system\nversion: 1\n---\nbody").kind).toBe("system");
    expect(parseSkillMarkdownLoose("---\ntitle: t\nversion: 1\n---\nbody").kind).toBe("on-demand");
    expect(parseSkillMarkdownLoose("---\ntitle: t\nload: always\nversion: 1\n---\nbody").kind).toBe("on-demand");
  });

  it("往返一致：kind 双向保留", () => {
    for (const kind of ["system", "on-demand"] as const) {
      const back = parseSkillMarkdownLoose(
        buildSkillMarkdown({ id: "g", title: "t", description: "d", instructions: "i", kind }),
      );
      expect(back.kind).toBe(kind);
    }
  });
});
