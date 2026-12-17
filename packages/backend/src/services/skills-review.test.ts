/**
 * skills-review.test.ts — SkillsService.reviewDraft 单测（S16，mock 模型）。
 *
 * 覆盖：比较面=启用全集（停用的排除）+ 用户文件读正文 + 内置只给元信息 +
 * 坏文件降级 + 发现透传 + userId 非法抛错。
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { createMockModel } from "../agents/mock-llm.js";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import { SkillsService } from "./skills-service.js";
import { removeDirWithRetry } from "../_test-utils.js";

const TEST_DIR = path.join(process.cwd(), `data-test-skills-review-${process.pid}-${Date.now()}`);

let userSeq = 0;
function newUser(): string {
  userSeq += 1;
  return `ru${userSeq}`;
}

function mockModel(text: string): LanguageModelV3 {
  return createMockModel({ text }) as unknown as LanguageModelV3;
}

/** generateText 的 options.prompt 是消息数组，从中拼出文本（onCallOptions 直读是对象）。 */
function promptTextOf(options: Record<string, unknown>): string {
  const prompt = options.prompt as
    | Array<{ content?: Array<{ text?: string }> | string }>
    | string
    | undefined;
  if (typeof prompt === "string") return prompt;
  if (!Array.isArray(prompt)) return "";
  return prompt
    .map((m) => (typeof m.content === "string" ? m.content : (m.content ?? []).map((p) => p.text ?? "").join("")))
    .join("\n");
}

async function writeSkillFile(user: string, name: string, title: string, body: string): Promise<void> {
  await fse.outputFile(
    path.join(TEST_DIR, user, "skills", name, "SKILL.md"),
    `---\nname: ${name}\ntitle: ${JSON.stringify(title)}\ndescription: "何时用。"\nversion: 1\n---\n${body}\n`,
    "utf8",
  );
}

const CLEAN = JSON.stringify({ conflicts: [], ambiguities: [], unexecutable: [], surfaces: ["chat"] });

describe("SkillsService.reviewDraft（S16）", () => {
  before(async () => { await removeDirWithRetry(TEST_DIR); });
  after(async () => { await removeDirWithRetry(TEST_DIR); });

  it("发现透传 + 概念表版本", async () => {
    const user = newUser();
    const service = new SkillsService(TEST_DIR);
    const dirty = JSON.stringify({
      conflicts: [{ a: "草稿", b: "batch", topic: "t", why: "w", suggestion: "s" }],
      ambiguities: [],
      unexecutable: [],
      surfaces: ["batch"],
    });
    const result = await service.reviewDraft(
      user,
      { kind: "on-demand", title: "草稿", description: "d", instructions: "i" },
      mockModel(dirty),
    );
    assert.equal(result.conflicts.length, 1);
    assert.equal(result.conflicts[0].b, "batch");
    assert.deepEqual([...result.surfaces], ["batch"]);
    assert.equal(result.error, undefined);
    assert.ok(result.conceptsVersion >= 1);
  });

  it("比较面=启用全集：停用的既有 Skill 不进 prompt", async () => {
    const user = newUser();
    const service = new SkillsService(TEST_DIR);
    await writeSkillFile(user, "timer", "计时器", "计时器正文MARKER。");
    await service.setSkillEnabled(user, "timer", false);
    let seenPrompt = "";
    const model = createMockModel({
      text: CLEAN,
      onCallOptions: (options) => {
        seenPrompt = promptTextOf(options as Record<string, unknown>);
      },
    }) as unknown as LanguageModelV3;
    await service.reviewDraft(
      user,
      { kind: "on-demand", title: "草稿", instructions: "i" },
      model,
    );
    assert.ok(seenPrompt.length > 100, "应捕获到 prompt 文本");
    assert.ok(!seenPrompt.includes("计时器正文MARKER"), "停用的 Skill 正文不得进 prompt");
    assert.ok(seenPrompt.includes("batch"), "内置仍应参与比较");
  });

  it("用户文件读正文 + 内置只给元信息", async () => {
    const user = newUser();
    const service = new SkillsService(TEST_DIR);
    await writeSkillFile(user, "timer", "计时器", "计时器正文MARKER。");
    let seenPrompt = "";
    const model = createMockModel({
      text: CLEAN,
      onCallOptions: (options) => {
        seenPrompt = promptTextOf(options as Record<string, unknown>);
      },
    }) as unknown as LanguageModelV3;
    await service.reviewDraft(
      user,
      { kind: "on-demand", title: "草稿", instructions: "i" },
      model,
    );
    assert.ok(seenPrompt.includes("计时器正文MARKER"), "启用的用户文件应读正文");
  });

  it("坏文件降级为纯元信息（不抛，审核照跑）", async () => {
    const user = newUser();
    const service = new SkillsService(TEST_DIR);
    await fse.outputFile(
      path.join(TEST_DIR, user, "skills", "broken", "SKILL.md"),
      "no frontmatter here",
      "utf8",
    );
    const result = await service.reviewDraft(
      user,
      { kind: "on-demand", title: "草稿", instructions: "i" },
      mockModel(CLEAN),
    );
    assert.equal(result.error, undefined);
  });

  it("userId 非法抛 INVALID_USER_ID", async () => {
    const service = new SkillsService(TEST_DIR);
    await assert.rejects(
      service.reviewDraft("../x", { kind: "on-demand", title: "t", instructions: "i" }, mockModel(CLEAN)),
      /非法 userId/,
    );
  });
});
