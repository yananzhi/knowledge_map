/**
 * CJK-friendly 强调规范回归：闭合 `**` 前是句末标点、后紧跟中文（无空格）时，
 * CommonMark 不识别为加粗；接入 remark-cjk-friendly 后，笔记解析链路应识别为加粗。
 * 语料取自 2026-12-29 LLM 编辑笔记时实际写出的句子（截图问题）。
 */
import { describe, expect, it } from "vitest";
import { parseMarkdownSource } from "./markdown-codec.js";
import { convertMarkdownDocumentToBlocks } from "./markdown-blocks.js";
import { mapVisibleSelectionToMarkdown } from "./markdown-selection.js";

const SCREENSHOT_SENTENCE =
  "因此，这套旧算法得到：**车内与地面都认为两端在第 $3$ 秒同时被击中。**绝对同时性保住了，代价是地面上的两束光不再都具有速率 $c$。";

interface TextRun {
  readonly type: string;
  readonly text?: string;
  readonly styles?: Record<string, boolean>;
}

function paragraphContent(markdown: string): readonly TextRun[] {
  const blocks = convertMarkdownDocumentToBlocks(markdown);
  const first = blocks[0]?.[0] as { type?: string; content?: readonly TextRun[] } | undefined;
  expect(first?.type).toBe("paragraph");
  return first?.content ?? [];
}

describe("CJK-friendly 加粗（闭合 ** 前是标点、后紧跟中文）", () => {
  it("笔记块转换把截图那句识别为 bold，而不是字面星号", () => {
    const content = paragraphContent(SCREENSHOT_SENTENCE);
    const boldRuns = content.filter((run) => run.type === "text" && run.styles?.bold);
    const boldText = boldRuns.map((run) => run.text ?? "").join("");
    expect(boldText).toBe("车内与地面都认为两端在第  秒同时被击中。");
    expect(content.some((run) => run.type === "inlineMath")).toBe(true);

    const plainText = content
      .filter((run) => run.type === "text")
      .map((run) => run.text ?? "")
      .join("");
    expect(plainText).not.toContain("**");
    expect(plainText).toContain("绝对同时性保住了");
  });

  it("源码切片保持原始字节不变，仍是单个 paragraph", () => {
    const document = parseMarkdownSource(SCREENSHOT_SENTENCE);
    expect(document.slices).toHaveLength(1);
    expect(document.slices[0]?.nodeType).toBe("paragraph");
    expect(document.slices[0]?.markdown).toBe(SCREENSHOT_SENTENCE);
  });

  it("skill 里的错误示例也能被识别为加粗", () => {
    const content = paragraphContent("错误：**真空光速都相同。**为了简化……");
    const bold = content.find((run) => run.styles?.bold);
    expect(bold?.text).toBe("真空光速都相同。");
    expect(content.map((run) => run.text ?? "").join("")).toBe("错误：真空光速都相同。为了简化……");
  });

  it("原本正确的写法（标点在 ** 外）不受影响", () => {
    const content = paragraphContent("正确：**真空光速都相同**。为了简化……");
    const bold = content.find((run) => run.styles?.bold);
    expect(bold?.text).toBe("真空光速都相同");
    const plainText = content.map((run) => run.text ?? "").join("");
    expect(plainText).toBe("正确：真空光速都相同。为了简化……");
  });

  it("选区映射能落在 CJK 标点结尾的加粗内容里", () => {
    const mapped = mapVisibleSelectionToMarkdown(
      "前文**重点。**后文",
      [{ text: "前文重点。后文", mappable: true }],
      { startBlock: 0, startOffset: 2, endBlock: 0, endOffset: 5 },
    );
    expect(mapped).toEqual({ status: "mapped", from: 4, to: 7, text: "重点。" });
  });
});
