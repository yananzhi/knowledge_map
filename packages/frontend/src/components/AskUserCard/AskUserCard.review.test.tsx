import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom";
import { AskUserCard } from "./AskUserCard.js";
import { parseAskUserArgs } from "../ChatPanel/ChatPanel.js";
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

describe("AskUserCard stranger-review", () => {
  // S3 [type safety]: 超长 question 前端不截断/不拒，后端 schema 为唯一强制点——回归锁定
  it("S3 超长 question 照常解析（强制点在后端）", () => {
    const ask = parseAskUserArgs("c-long", { question: "x".repeat(501), options: ["a"] });
    expect(ask).not.toBeNull();
    expect(ask?.question.length).toBe(501);
  });

  // S5 [concurrency]: 同 tick 内两次提交只应透传一次 onSubmit
  it("S5 同步双击提交只调用一次 onSubmit", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const onSubmit = vi.fn(() => gate);
    render(<AskUserCard ask={singleAsk()} onSubmit={onSubmit} />);
    fireEvent.click(screen.getByText("物理"));
    const btn = screen.getByRole("button", { name: "提交" });
    fireEvent.click(btn);
    fireEvent.click(btn);
    release();
    await gate;
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });
});
