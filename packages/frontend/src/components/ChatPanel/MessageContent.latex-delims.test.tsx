/**
 * Bug2 TDD: 聊天框容易出现未渲染的 LaTeX。
 *
 * LLM 常输出 \(...\) / \[...\] 分隔符，但 MessageContent 只配了
 * remark-math（默认只认 $...$ / $$...$$），导致 \( \sqrt{4}=2 \) 原样显示。
 * 期望：预处理把 \(...\) → $...$、\[...\] → $$...$$ 后 KaTeX 正常渲染。
 */
import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import "@testing-library/jest-dom";
import { MessageContent } from "./MessageContent.js";

const t = (key: string) => key;

describe("Bug2: MessageContent LaTeX 分隔符归一化", () => {
  it("\\(...\\) 行内公式应被 KaTeX 渲染", () => {
    const { container } = render(
      <MessageContent content={"\\(\\sqrt{4}=2\\)"} streaming={false} t={t} />,
    );
    // KaTeX 渲染后应出现 .katex 元素，而不是原样文本
    expect(container.querySelector(".katex")).not.toBeNull();
    expect(screen.queryByText("\\(\\sqrt{4}=2\\)")).not.toBeInTheDocument();
  });

  it("\\[...\\] 行间公式应被 KaTeX 渲染", () => {
    const { container } = render(
      <MessageContent content={"\\[x^2 + 1 = 0\\]"} streaming={false} t={t} />,
    );
    expect(container.querySelector(".katex")).not.toBeNull();
  });

  it("$...$ 原有写法回归保护", () => {
    const { container } = render(
      <MessageContent content={"$\\sqrt{4}=2$"} streaming={false} t={t} />,
    );
    expect(container.querySelector(".katex")).not.toBeNull();
  });

  it("同一消息多个 \\(...\\) 公式都渲染", () => {
    const { container } = render(
      <MessageContent content={"a \\(x+3=8\\) b \\(y=10\\) c"} streaming={false} t={t} />,
    );
    expect(container.querySelectorAll(".katex").length).toBeGreaterThanOrEqual(2);
  });

  it("行内代码中的 \\(...\\) 不改写（字面显示不被破坏）", () => {
    const { container } = render(
      <MessageContent content={"用 `\\(x\\)` 包裹行内公式"} streaming={false} t={t} />,
    );
    // 代码块内保持字面量：页面文本仍含 \(x\)，且代码块外无公式所以无 KaTeX
    expect(container.querySelector("code")?.textContent).toContain("\\(x\\)");
    expect(container.querySelector(".katex")).toBeNull();
  });

  it("未闭合分隔符不崩（流式中途保持原文）", () => {
    const { container } = render(
      <MessageContent content={"还在输入 \\(x+3="} streaming={true} t={t} />,
    );
    expect(container.querySelector(".katex")).toBeNull();
  });

  it("双斜杠命令应归一化渲染为 ×/π", () => {
    const { container } = render(
      <MessageContent content={"半径是2米：$C = 2 \\\\times \\\\pi \\\\times r$"} streaming={false} t={t} />,
    );
    const html = container.querySelector(".katex-html")?.textContent ?? "";
    expect(html).toContain("×");
    expect(html).toContain("π");
    expect(html).not.toContain("times");
  });

  it("双斜杠数字公式应渲染为 ×", () => {
    const { container } = render(
      <MessageContent content={"就是你写的 $2 \\\\times 3.14 \\\\times 2 = 12.56$ 米"} streaming={false} t={t} />,
    );
    const html = container.querySelector(".katex-html")?.textContent ?? "";
    expect(html).toContain("×");
    expect(html).not.toContain("times");
  });

  it("行内代码中的双斜杠不改写", () => {
    const { container } = render(
      <MessageContent content={"用 `2 \\\\times 3` 表示"} streaming={false} t={t} />,
    );
    expect(container.querySelector("code")?.textContent).toContain("\\\\times");
    expect(container.querySelector(".katex")).toBeNull();
  });
});
