import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import "@testing-library/jest-dom";
import { AskUserCard } from "./AskUserCard.js";
import type { AskUserPayload } from "../../services/api/chat.js";

type AskOverrides = Partial<AskUserPayload & { timeout_mode?: string }>;

function singleAsk(overrides?: AskOverrides): AskUserPayload {
  return {
    ask_id: "a1",
    call_id: "c1",
    question: "Q1？",
    options: ["a", "b"],
    allow_free_text: false,
    option_mode: "single",
    required: true,
    ...overrides,
  } as AskUserPayload;
}

describe("AskUserCard timeout_mode", () => {
  it("none 显示不限时提示", () => {
    render(<AskUserCard ask={singleAsk({ timeout_mode: "none" })} onSubmit={vi.fn(() => Promise.resolve())} />);
    expect(screen.getByText("不限时，等你作答")).toBeInTheDocument();
  });

  it("缺省（short）不显示不限时提示", () => {
    render(<AskUserCard ask={singleAsk()} onSubmit={vi.fn(() => Promise.resolve())} />);
    expect(screen.queryByText("不限时，等你作答")).toBeNull();
  });
});
