import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, act, cleanup } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import type { SelectionContext, SelectionPrompt } from "@knowledge-world/shared";
import type { ChatPanelHandle } from "../ChatPanel/ChatPanel.js";
import { SelectionMenu } from "./SelectionMenu.js";
import {
  closeSelectionAsk,
  openSelectionAsk,
  resetSelectionAskStore,
} from "../../services/selection/selection-ask-store.js";

const mocks = vi.hoisted(() => ({
  apiGetSelectionPrompts: vi.fn(),
  apiPutSelectionPrompts: vi.fn(),
}));

vi.mock("../../services/api/selection-prompts.js", () => ({
  apiGetSelectionPrompts: mocks.apiGetSelectionPrompts,
  apiPutSelectionPrompts: mocks.apiPutSelectionPrompts,
}));

vi.mock("../../services/config.js", () => ({
  getUserId: () => "test-user",
}));

const explainPrompt: SelectionPrompt = {
  id: "explain-more",
  label: "再详细解释一下",
  prompt: "请更详细地解释以下内容，最好结合例子说明。",
};

const kidPrompt: SelectionPrompt = {
  id: "kid-mode",
  label: "用初中生能听懂的话讲",
  prompt: "请用初中生能听懂的话解释。",
};

const pageContext: SelectionContext = {
  text: "大气压强产生的原因是空气受到重力作用",
  truncated: false,
  source: { type: "page", nodeId: "atmospheric-pressure-intro", pageTitle: "大气压强" },
  location: { headingPath: ["大气压强", "一、大气压强的存在"], startOffset: 412, endOffset: 438 },
};

function renderMenu(isMobile = false) {
  const sendMessageWithSelection = vi.fn();
  const addSelectionToInput = vi.fn();
  const setMobileView = vi.fn();
  const handle = { sendMessageWithSelection, addSelectionToInput } as unknown as ChatPanelHandle;
  render(
    <SelectionMenu
      isMobile={isMobile}
      chatPanelRef={{ current: handle }}
      setMobileView={setMobileView}
    />,
  );
  return { sendMessageWithSelection, addSelectionToInput, setMobileView };
}

function openMenu(mode: "menu" | "pill" = "menu") {
  act(() => {
    openSelectionAsk({
      context: pageContext,
      anchor: { x: 100, y: 120, rect: { left: 80, top: 100, right: 200, bottom: 120, width: 120, height: 20 } },
      mode,
    });
  });
}

describe("SelectionMenu", () => {
  beforeEach(() => {
    resetSelectionAskStore();
    mocks.apiGetSelectionPrompts.mockReset();
    mocks.apiPutSelectionPrompts.mockReset();
    mocks.apiGetSelectionPrompts.mockResolvedValue({
      prompts: [explainPrompt, kidPrompt],
      customized: true,
    });
  });

  afterEach(() => {
    cleanup();
    closeSelectionAsk();
    resetSelectionAskStore();
  });

  it("renders preview, source, location and backend presets", async () => {
    renderMenu();
    openMenu();
    expect(await screen.findByTestId("selection-menu-preview")).toBeInTheDocument();
    expect(screen.getByTestId("selection-menu-preview")).toHaveTextContent("大气压强产生的原因是空气受到重力作用");
    expect(screen.getByTestId("selection-menu-source")).toHaveTextContent("学习页面《大气压强》");
    expect(screen.getByTestId("selection-menu-location")).toHaveTextContent("一、大气压强的存在");
    expect(await screen.findByTestId("selection-preset-kid-mode")).toHaveTextContent("用初中生能听懂的话讲");
    expect(mocks.apiGetSelectionPrompts).toHaveBeenCalledWith("test-user");
  });

  it("clicking a preset immediately sends preset prompt + typed requirement with context", async () => {
    const { sendMessageWithSelection, setMobileView } = renderMenu();
    openMenu();
    const presetButton = await screen.findByTestId("selection-preset-explain-more");
    fireEvent.change(screen.getByTestId("selection-menu-input"), { target: { value: "用初中生能听懂的话" } });
    fireEvent.click(presetButton);
    expect(sendMessageWithSelection).toHaveBeenCalledWith(
      `${explainPrompt.prompt}\n用初中生能听懂的话`,
      pageContext,
    );
    expect(setMobileView).not.toHaveBeenCalled();
    expect(screen.queryByTestId("selection-menu")).not.toBeInTheDocument();
  });

  it("send-to-chat uses typed input, or a default prompt when empty", async () => {
    const { sendMessageWithSelection } = renderMenu();
    openMenu();
    await screen.findByTestId("selection-preset-explain-more");
    fireEvent.click(screen.getByTestId("selection-send-button"));
    expect(sendMessageWithSelection).toHaveBeenLastCalledWith("请基于以下选中的内容帮我解答。", pageContext);

    openMenu();
    await screen.findByTestId("selection-preset-explain-more");
    fireEvent.change(screen.getByTestId("selection-menu-input"), { target: { value: "帮我出个类似题" } });
    fireEvent.click(screen.getByTestId("selection-send-button"));
    expect(sendMessageWithSelection).toHaveBeenLastCalledWith("帮我出个类似题", pageContext);
  });

  it("supports Ctrl/Cmd+Enter to send", async () => {
    const { sendMessageWithSelection } = renderMenu();
    openMenu();
    await screen.findByTestId("selection-preset-explain-more");
    const input = screen.getByTestId("selection-menu-input");
    fireEvent.change(input, { target: { value: "再举个例子" } });
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
    expect(sendMessageWithSelection).toHaveBeenCalledWith("再举个例子", pageContext);
  });

  it("fill-to-chat adds the selection to the chat input without sending", async () => {
    const { sendMessageWithSelection, addSelectionToInput } = renderMenu();
    openMenu();
    await screen.findByTestId("selection-preset-explain-more");
    fireEvent.change(screen.getByTestId("selection-menu-input"), { target: { value: "请解释一下" } });
    fireEvent.click(screen.getByTestId("selection-fill-button"));
    expect(addSelectionToInput).toHaveBeenCalledWith("请解释一下", pageContext);
    expect(sendMessageWithSelection).not.toHaveBeenCalled();
    expect(screen.queryByTestId("selection-menu")).not.toBeInTheDocument();
  });

  it("fill-to-chat with empty input only fills the selection card (no default prompt)", async () => {
    const { addSelectionToInput } = renderMenu();
    openMenu();
    await screen.findByTestId("selection-preset-explain-more");
    fireEvent.click(screen.getByTestId("selection-fill-button"));
    expect(addSelectionToInput).toHaveBeenCalledWith("", pageContext);
  });

  it("mobile: fill-to-chat switches to chat view", async () => {
    const { addSelectionToInput, setMobileView } = renderMenu(true);
    openMenu("pill");
    fireEvent.click(screen.getByTestId("selection-ask-pill"));
    await screen.findByTestId("selection-preset-explain-more");
    fireEvent.click(screen.getByTestId("selection-fill-button"));
    expect(setMobileView).toHaveBeenCalledWith("chat");
    expect(addSelectionToInput).toHaveBeenCalledWith("", pageContext);
  });

  it("mobile: selection pill opens bottom sheet and switches to chat view on send", async () => {
    const { sendMessageWithSelection, setMobileView } = renderMenu(true);
    openMenu("pill");
    const pill = screen.getByTestId("selection-ask-pill");
    expect(pill).toHaveTextContent("问问 AI");
    fireEvent.click(pill);
    expect(screen.getByTestId("selection-menu")).toBeInTheDocument();
    expect(screen.getByTestId("selection-sheet-backdrop")).toBeInTheDocument();
    const presetButton = await screen.findByTestId("selection-preset-explain-more");
    fireEvent.click(presetButton);
    expect(setMobileView).toHaveBeenCalledWith("chat");
    expect(sendMessageWithSelection).toHaveBeenCalledWith(explainPrompt.prompt, pageContext);
  });

  it("manages presets: add/edit/delete then save to backend", async () => {
    mocks.apiPutSelectionPrompts.mockImplementation(async (_userId: string, prompts: SelectionPrompt[]) => ({
      prompts,
      customized: true,
    }));
    renderMenu();
    openMenu();
    await screen.findByTestId("selection-preset-explain-more");
    fireEvent.click(screen.getByTestId("selection-manage-button"));
    expect(screen.getByTestId("selection-manager")).toBeInTheDocument();

    // edit built-in label/prompt
    fireEvent.change(screen.getByTestId("selection-manage-label-0"), { target: { value: "再讲讲" } });
    fireEvent.change(screen.getByTestId("selection-manage-prompt-0"), { target: { value: "请再讲一遍" } });
    // delete the second preset
    fireEvent.click(screen.getByTestId("selection-manage-delete-1"));
    // add a new one
    fireEvent.click(screen.getByTestId("selection-manage-add"));
    fireEvent.change(screen.getByTestId("selection-manage-label-1"), { target: { value: "举个例子" } });
    fireEvent.change(screen.getByTestId("selection-manage-prompt-1"), { target: { value: "请举一个例子" } });
    fireEvent.click(screen.getByTestId("selection-manage-save"));

    await waitFor(() => {
      expect(mocks.apiPutSelectionPrompts).toHaveBeenCalledTimes(1);
    });
    const saved = mocks.apiPutSelectionPrompts.mock.calls[0]![1] as SelectionPrompt[];
    expect(saved).toHaveLength(2);
    expect(saved[0]).toMatchObject({ id: "explain-more", label: "再讲讲", prompt: "请再讲一遍" });
    expect(saved[1]).toMatchObject({ label: "举个例子", prompt: "请举一个例子" });
    expect(saved[1]!.id).not.toBe("explain-more");

    await waitFor(() => {
      expect(screen.getByTestId("selection-preset-explain-more")).toHaveTextContent("再讲讲");
    });
  });

  it("shows validation error and does not call backend when a preset is incomplete", async () => {
    renderMenu();
    openMenu();
    await screen.findByTestId("selection-preset-explain-more");
    fireEvent.click(screen.getByTestId("selection-manage-button"));
    fireEvent.change(screen.getByTestId("selection-manage-label-0"), { target: { value: "" } });
    fireEvent.click(screen.getByTestId("selection-manage-save"));
    expect(await screen.findByTestId("selection-manage-error")).toBeInTheDocument();
    expect(mocks.apiPutSelectionPrompts).not.toHaveBeenCalled();
  });

  it("falls back to default presets when loading fails (and disables preset management)", async () => {
    mocks.apiGetSelectionPrompts.mockRejectedValue(new Error("network"));
    renderMenu();
    openMenu();
    expect(await screen.findByTestId("selection-preset-explain-more")).toHaveTextContent("再详细解释一下");
    expect(screen.getByTestId("selection-presets-error")).toBeInTheDocument();
    expect(screen.getByTestId("selection-manage-button")).toBeDisabled();
  });

  it("closes via the × button", async () => {
    renderMenu();
    openMenu();
    await screen.findByTestId("selection-preset-explain-more");
    fireEvent.click(screen.getByTestId("selection-close-button"));
    expect(screen.queryByTestId("selection-menu")).not.toBeInTheDocument();
  });

  it("closes when clicking outside or pressing Escape", async () => {
    renderMenu();
    openMenu();
    await screen.findByTestId("selection-preset-explain-more");
    fireEvent.pointerDown(document.body);
    expect(screen.queryByTestId("selection-menu")).not.toBeInTheDocument();

    openMenu();
    await screen.findByTestId("selection-preset-explain-more");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("selection-menu")).not.toBeInTheDocument();
  });
});
