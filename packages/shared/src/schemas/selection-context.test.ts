import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  SelectionContextSchema,
  SelectionLocationSchema,
  SELECTION_INSTRUCTION_MAX_CHARS,
  SELECTION_TEXT_MAX_CHARS,
} from "./selection-context.js";
import {
  DEFAULT_SELECTION_PROMPTS,
  SelectionPromptsFileSchema,
  SelectionPromptsPutBodySchema,
  defaultSelectionPrompts,
} from "./selection-prompts.js";

const noteUid = "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced";

const pageContext = {
  text: "大气压强产生的原因是空气受到重力作用",
  source: {
    type: "page",
    tabId: "page-1",
    nodeId: "atmospheric-pressure-intro",
    pageTitle: "大气压强",
    pageUrl: "/api/pages/default/atmospheric-pressure-intro/atmospheric-pressure-intro.html",
    htmlFile: "atmospheric-pressure-intro.html",
  },
  location: {
    headingPath: ["大气压强", "一、大气压强的存在"],
    blockTag: "p",
    blockIndex: 2,
    startOffset: 412,
    endOffset: 438,
    prefix: "我们来看",
    suffix: "这是因为",
    viewportRatio: 0.38,
  },
};

void describe("SelectionContextSchema", () => {
  void it("accepts page / note / wrongbook selection contexts", () => {
    const page = SelectionContextSchema.parse(pageContext);
    assert.equal(page.truncated, false);
    assert.equal(page.source.type, "page");
    assert.deepEqual(page.location.headingPath, ["大气压强", "一、大气压强的存在"]);

    const note = SelectionContextSchema.safeParse({
      text: "重点内容",
      truncated: true,
      source: { type: "note", nodeId: "area-notes", noteUid, noteTitle: "我的笔记", revision: "r1" },
      location: { headingPath: ["第一章"], markdownSelection: { from: 10, to: 14 } },
    });
    assert.equal(note.success, true);

    const wrongbook = SelectionContextSchema.safeParse({
      text: "解析文字",
      source: { type: "wrongbook", nodeId: "wb", entryId: "e1", questionIndex: 1, questionTitle: "第 1 题" },
      location: { field: "explanation", startOffset: 0, endOffset: 4 },
    });
    assert.equal(wrongbook.success, true);
  });

  void it("accepts an optional per-card instruction and rejects invalid values", () => {
    const withInstruction = SelectionContextSchema.parse({ ...pageContext, instruction: "请用生活例子解释" });
    assert.equal(withInstruction.instruction, "请用生活例子解释");
    assert.equal(SelectionContextSchema.parse(pageContext).instruction, undefined);
    assert.equal(
      SelectionContextSchema.safeParse({ ...pageContext, instruction: "" }).success,
      false,
    );
    assert.equal(
      SelectionContextSchema.safeParse({
        ...pageContext,
        instruction: "x".repeat(SELECTION_INSTRUCTION_MAX_CHARS + 1),
      }).success,
      false,
    );
    assert.equal(
      SelectionContextSchema.safeParse({ ...pageContext, instruction: 123 }).success,
      false,
    );
  });

  void it("rejects invalid shapes and oversized text", () => {
    assert.equal(SelectionContextSchema.safeParse({ ...pageContext, text: "" }).success, false);
    assert.equal(
      SelectionContextSchema.safeParse({ ...pageContext, text: "x".repeat(SELECTION_TEXT_MAX_CHARS + 1) }).success,
      false,
    );
    assert.equal(
      SelectionContextSchema.safeParse({ ...pageContext, extra: true }).success,
      false,
    );
    assert.equal(
      SelectionContextSchema.safeParse({
        ...pageContext,
        source: { type: "note", nodeId: "n", noteUid: "not-a-uuid", noteTitle: "t" },
      }).success,
      false,
    );
    assert.equal(
      SelectionLocationSchema.safeParse({ headingPath: [], viewportRatio: 1.5 }).success,
      false,
    );
    assert.equal(
      SelectionLocationSchema.safeParse({ headingPath: [], markdownSelection: { from: 5, to: 2 } }).success,
      false,
    );
  });
});

void describe("selection prompts schema", () => {
  void it("provides the built-in explain-more preset", () => {
    assert.equal(DEFAULT_SELECTION_PROMPTS.length, 1);
    assert.equal(DEFAULT_SELECTION_PROMPTS[0]!.id, "explain-more");
    assert.equal(DEFAULT_SELECTION_PROMPTS[0]!.label, "再详细解释一下");
    const copy = defaultSelectionPrompts();
    copy[0]!.label = "changed";
    assert.equal(DEFAULT_SELECTION_PROMPTS[0]!.label, "再详细解释一下");
  });

  void it("validates file/put bodies and rejects duplicates / bad ids", () => {
    const prompt = { id: "explain-more", label: "再详细解释一下", prompt: "请解释" };
    assert.equal(SelectionPromptsFileSchema.safeParse({ version: 1, prompts: [prompt] }).success, true);
    assert.equal(SelectionPromptsFileSchema.safeParse({ version: 2, prompts: [prompt] }).success, false);
    assert.equal(
      SelectionPromptsPutBodySchema.safeParse({ prompts: [prompt, prompt] }).success,
      false,
    );
    assert.equal(
      SelectionPromptsPutBodySchema.safeParse({
        prompts: [prompt, { ...prompt, id: "other" }],
      }).success,
      false,
    );
    assert.equal(
      SelectionPromptsPutBodySchema.safeParse({ prompts: [{ ...prompt, id: "bad id" }] }).success,
      false,
    );
    assert.equal(
      SelectionPromptsPutBodySchema.safeParse({ prompts: [{ ...prompt, label: "   " }] }).success,
      false,
    );
    assert.equal(
      SelectionPromptsPutBodySchema.safeParse({ prompts: [{ ...prompt, prompt: "x".repeat(501) }] }).success,
      false,
    );
    assert.equal(
      SelectionPromptsPutBodySchema.safeParse({
        prompts: Array.from({ length: 21 }, (_, i) => ({ ...prompt, id: `p-${i}` })),
      }).success,
      false,
    );
  });
});
