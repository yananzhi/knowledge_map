import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "@testing-library/jest-dom";
import { AskUserCard } from "./AskUserCard.js";
import type { AskUserPayload } from "../../services/api/chat.js";

function singleAsk(overrides?: Partial<AskUserPayload>): AskUserPayload {
  return {
    ask_id: "a1",
    call_id: "c1",
    question: "挂到哪个学科？",
    options: ["数学", "物理"],
    allow_free_text: false,
    option_mode: "single",
    required: true,
    ...overrides,
  };
}

describe("AskUserCard", () => {
  it("单选：选中一项后提交透传选项", async () => {
    const onSubmit = vi.fn(() => Promise.resolve());
    render(<AskUserCard ask={singleAsk()} onSubmit={onSubmit} />);
    await userEvent.click(screen.getByText("物理"));
    await userEvent.click(screen.getByRole("button", { name: "提交" }));
    expect(onSubmit).toHaveBeenCalledWith({ selected_options: ["物理"], free_text: "" });
  });

  it("多选：可提交多项", async () => {
    const onSubmit = vi.fn(() => Promise.resolve());
    render(
      <AskUserCard
        ask={singleAsk({ options: ["分数", "小数", "百分数"], option_mode: "multiple" })}
        onSubmit={onSubmit}
      />,
    );
    await userEvent.click(screen.getByText("分数"));
    await userEvent.click(screen.getByText("百分数"));
    await userEvent.click(screen.getByRole("button", { name: "提交" }));
    expect(onSubmit).toHaveBeenCalledWith({ selected_options: ["分数", "百分数"], free_text: "" });
  });

  it("required 下未选择时提交按钮禁用", () => {
    const onSubmit = vi.fn(() => Promise.resolve());
    render(<AskUserCard ask={singleAsk()} onSubmit={onSubmit} />);
    expect(screen.getByRole("button", { name: "提交" })).toBeDisabled();
  });

  it("required=false 时跳过按钮提交空回答", async () => {
    const onSubmit = vi.fn(() => Promise.resolve());
    render(<AskUserCard ask={singleAsk({ required: false })} onSubmit={onSubmit} />);
    await userEvent.click(screen.getByRole("button", { name: "跳过" }));
    expect(onSubmit).toHaveBeenCalledWith({ selected_options: [], free_text: "", skipped: true });
  });

  it("选项文本行内渲染（radio 与文字同行不对位错行）", () => {
    const onSubmit = vi.fn(() => Promise.resolve());
    const { container } = render(<AskUserCard ask={singleAsk()} onSubmit={onSubmit} />);
    expect(container.querySelector("label p")).toBeNull();
  });

  it("仅文本形态：无选项列表，可填文本提交", async () => {
    const onSubmit = vi.fn(() => Promise.resolve());
    render(
      <AskUserCard
        ask={singleAsk({ options: [], allow_free_text: true, question: "补充年级？" })}
        onSubmit={onSubmit}
      />,
    );
    expect(screen.queryByRole("radio")).toBeNull();
    await userEvent.type(screen.getByLabelText("补充说明"), "初一");
    await userEvent.click(screen.getByRole("button", { name: "提交" }));
    expect(onSubmit).toHaveBeenCalledWith({ selected_options: [], free_text: "初一" });
  });
});
