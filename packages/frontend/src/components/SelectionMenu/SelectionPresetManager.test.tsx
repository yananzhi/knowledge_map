import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, act, cleanup } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import type { SelectionPrompt } from "@knowledge-world/shared";
import {
  SelectionPresetManager,
  type SelectionPresetManagerHandle,
} from "./SelectionPresetManager.js";

const mocks = vi.hoisted(() => ({
  apiPutSelectionPrompts: vi.fn(),
}));

vi.mock("../../services/api/selection-prompts.js", () => ({
  apiPutSelectionPrompts: mocks.apiPutSelectionPrompts,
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

function renderManager(options: { isMobile?: boolean; presets?: SelectionPrompt[] } = {}) {
  const onSaved = vi.fn();
  const onCancel = vi.fn();
  const ref = React.createRef<SelectionPresetManagerHandle>();
  const utils = render(
    <SelectionPresetManager
      ref={ref}
      isMobile={options.isMobile ?? false}
      userId="test-user"
      initialPresets={options.presets ?? [explainPrompt, kidPrompt]}
      onSaved={onSaved}
      onCancel={onCancel}
    />,
  );
  return { ...utils, onSaved, onCancel, ref };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("SelectionPresetManager", () => {
  beforeEach(() => {
    mocks.apiPutSelectionPrompts.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it("desktop: edits with live preview and dirty state, reorders items, and adds one with focus", async () => {
    renderManager();
    expect(screen.getByTestId("selection-manage-item-0")).toHaveClass("is-selected");
    expect(screen.getByText("所有更改已保存")).toBeInTheDocument();

    const label0 = screen.getByTestId("selection-manage-label-0");
    fireEvent.change(label0, { target: { value: "新解释" } });
    expect(screen.getByText("有未保存的更改")).toBeInTheDocument();
    expect(screen.getByTestId("selection-manage-preview")).toHaveTextContent("新解释");

    fireEvent.click(screen.getByTestId("selection-manage-add"));
    const label2 = await screen.findByTestId("selection-manage-label-2");
    await waitFor(() => expect(document.activeElement).toBe(label2));
    fireEvent.change(label2, { target: { value: "新提问" } });
    fireEvent.change(screen.getByTestId("selection-manage-prompt-2"), { target: { value: "新提示词" } });
    expect(screen.getByTestId("selection-manage-item-2")).toHaveTextContent("新提问");

    fireEvent.click(screen.getByTestId("selection-manage-up"));
    expect(screen.getByTestId("selection-manage-item-1")).toHaveTextContent("新提问");
    expect(screen.getByTestId("selection-manage-label-1")).toHaveValue("新提问");
    fireEvent.click(screen.getByTestId("selection-manage-down"));
    expect(screen.getByTestId("selection-manage-item-2")).toHaveTextContent("新提问");
    expect(mocks.apiPutSelectionPrompts).not.toHaveBeenCalled();
  });

  it("validates empty and duplicate labels, marks both duplicates, and focuses the invalid field", async () => {
    renderManager();
    fireEvent.change(screen.getByTestId("selection-manage-label-0"), { target: { value: "" } });
    fireEvent.click(screen.getByTestId("selection-manage-save"));
    expect(await screen.findByTestId("selection-manage-error")).toBeInTheDocument();
    expect(screen.getByTestId("selection-manage-label-error")).toHaveTextContent("请填写按钮名称");
    expect(document.activeElement).toBe(screen.getByTestId("selection-manage-label-0"));
    expect(mocks.apiPutSelectionPrompts).not.toHaveBeenCalled();

    fireEvent.change(screen.getByTestId("selection-manage-label-0"), { target: { value: kidPrompt.label } });
    fireEvent.click(screen.getByTestId("selection-manage-save"));
    await waitFor(() => expect(screen.getByTestId("selection-manage-error")).toHaveTextContent("不能重复"));
    expect(screen.getByTestId("selection-manage-label-error")).toHaveTextContent("名称重复");
    expect(screen.getByTestId("selection-manage-item-0")).toHaveTextContent("名称重复");
    expect(screen.getByTestId("selection-manage-item-1")).toHaveTextContent("名称重复");
    expect(mocks.apiPutSelectionPrompts).not.toHaveBeenCalled();

    fireEvent.change(screen.getByTestId("selection-manage-label-0"), { target: { value: "新的解释" } });
    expect(screen.getByTestId("selection-manage-item-1").querySelector(".selection-pm-row-err")).toBeNull();
  });

  it("flags a missing prompt and focuses the prompt field", async () => {
    renderManager();
    fireEvent.change(screen.getByTestId("selection-manage-prompt-0"), { target: { value: "   " } });
    fireEvent.click(screen.getByTestId("selection-manage-save"));
    expect(await screen.findByTestId("selection-manage-error")).toBeInTheDocument();
    expect(screen.getByTestId("selection-manage-prompt-error")).toHaveTextContent("请填写提示词");
    expect(document.activeElement).toBe(screen.getByTestId("selection-manage-prompt-0"));
    expect(mocks.apiPutSelectionPrompts).not.toHaveBeenCalled();
  });

  it("stays on the current row when it has errors, otherwise jumps to the first error row", async () => {
    renderManager();
    fireEvent.change(screen.getByTestId("selection-manage-prompt-0"), { target: { value: "" } });
    fireEvent.click(screen.getByTestId("selection-manage-item-1"));
    fireEvent.change(screen.getByTestId("selection-manage-prompt-1"), { target: { value: "" } });
    fireEvent.click(screen.getByTestId("selection-manage-save"));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("selection-manage-prompt-1")));
    expect(screen.getByTestId("selection-manage-label-1")).toBeInTheDocument();

    fireEvent.change(screen.getByTestId("selection-manage-prompt-1"), { target: { value: "修好了" } });
    fireEvent.click(screen.getByTestId("selection-manage-save"));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("selection-manage-prompt-0")));
    expect(screen.getByTestId("selection-manage-label-0")).toBeInTheDocument();
  });

  it("saves once while pending, locks controls/backdrop/Esc, and recovers after a failed save", async () => {
    const pending = deferred<{ prompts: SelectionPrompt[]; customized: boolean }>();
    mocks.apiPutSelectionPrompts
      .mockImplementationOnce(() => pending.promise)
      .mockImplementationOnce(async (_userId: string, prompts: SelectionPrompt[]) => ({ prompts, customized: true }));
    const { onSaved, onCancel, ref } = renderManager();

    fireEvent.click(screen.getByTestId("selection-manage-save"));
    fireEvent.click(screen.getByTestId("selection-manage-save"));
    expect(mocks.apiPutSelectionPrompts).toHaveBeenCalledTimes(1);
    const saveButton = screen.getByTestId("selection-manage-save");
    expect(saveButton).toBeDisabled();
    expect(saveButton).toHaveTextContent("保存中…");
    expect(screen.getByTestId("selection-manage-cancel")).toBeDisabled();
    expect(screen.getByTestId("selection-manage-label-0")).toHaveAttribute("readonly");

    fireEvent.pointerDown(screen.getByTestId("selection-manager"));
    act(() => { ref.current?.handleEscape(); });
    expect(onCancel).not.toHaveBeenCalled();

    await act(async () => {
      pending.reject(new Error("network"));
      await pending.promise.catch(() => undefined);
    });
    await waitFor(() => expect(screen.getByTestId("selection-manage-error")).toHaveTextContent("保存失败"));
    expect(saveButton).not.toBeDisabled();
    expect(onSaved).not.toHaveBeenCalled();

    fireEvent.click(saveButton);
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(mocks.apiPutSelectionPrompts).toHaveBeenCalledTimes(2);
    const saved = mocks.apiPutSelectionPrompts.mock.calls[1]![1] as SelectionPrompt[];
    expect(saved.map((item) => item.id)).toEqual(["explain-more", "kid-mode"]);
  });

  it("does not call onSaved after unmount while a save is pending", async () => {
    const pending = deferred<{ prompts: SelectionPrompt[]; customized: boolean }>();
    mocks.apiPutSelectionPrompts.mockImplementationOnce(() => pending.promise);
    const { onSaved, unmount } = renderManager();
    fireEvent.click(screen.getByTestId("selection-manage-save"));
    expect(mocks.apiPutSelectionPrompts).toHaveBeenCalledTimes(1);
    unmount();
    await act(async () => {
      pending.resolve({ prompts: [explainPrompt, kidPrompt], customized: true });
      await pending.promise;
    });
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("restores defaults, handles an empty list, and enforces the 20-item limit", async () => {
    const restored = renderManager();
    fireEvent.change(screen.getByTestId("selection-manage-label-0"), { target: { value: "自定义" } });
    fireEvent.click(screen.getByTestId("selection-manage-restore"));
    expect(screen.getByTestId("selection-manage-label-0")).toHaveValue(explainPrompt.label);
    expect(screen.queryByTestId("selection-manage-item-1")).not.toBeInTheDocument();
    restored.unmount();

    const empty = renderManager({ presets: [] });
    expect(screen.getByTestId("selection-manage-empty")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("selection-manage-save"));
    expect(await screen.findByTestId("selection-manage-error")).toBeInTheDocument();
    expect(mocks.apiPutSelectionPrompts).not.toHaveBeenCalled();
    empty.unmount();

    const twenty = Array.from({ length: 20 }, (_, index) => ({
      id: `p-${index}`,
      label: `提问${index}`,
      prompt: `提示${index}`,
    }));
    renderManager({ presets: twenty });
    const addButton = screen.getByTestId("selection-manage-add");
    expect(addButton).toBeDisabled();
    expect(addButton).toHaveTextContent("已达 20 条上限");
  });

  it("mobile: list/edit flow supports add, back, validation jump, delete, and Esc handling", async () => {
    const { onSaved, onCancel, ref } = renderManager({ isMobile: true });
    expect(screen.getByTestId("selection-manage-list")).toBeInTheDocument();
    expect(screen.queryByTestId("selection-manage-label-0")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("selection-manage-item-1"));
    expect(screen.getByTestId("selection-manage-label-1")).toHaveValue(kidPrompt.label);
    fireEvent.click(screen.getByTestId("selection-manage-back"));
    expect(screen.getByTestId("selection-manage-list")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("selection-manage-add"));
    const label2 = await screen.findByTestId("selection-manage-label-2");
    expect(label2).toHaveValue("");
    await waitFor(() => expect(document.activeElement).toBe(label2));

    fireEvent.click(screen.getByTestId("selection-manage-back-footer"));
    expect(screen.getByTestId("selection-manage-list")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("selection-manage-save"));
    const labelAfterSave = await screen.findByTestId("selection-manage-label-2");
    await waitFor(() => expect(document.activeElement).toBe(labelAfterSave));
    expect(screen.getByTestId("selection-manage-error")).toBeInTheDocument();
    expect(mocks.apiPutSelectionPrompts).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("selection-manage-delete-2"));
    expect(screen.getByTestId("selection-manage-list")).toBeInTheDocument();
    expect(screen.queryByTestId("selection-manage-item-2")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("selection-manage-item-0"));
    expect(screen.getByTestId("selection-manage-label-0")).toBeInTheDocument();
    act(() => { ref.current?.handleEscape(); });
    expect(screen.getByTestId("selection-manage-list")).toBeInTheDocument();
    expect(onCancel).not.toHaveBeenCalled();
    act(() => { ref.current?.handleEscape(); });
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onSaved).not.toHaveBeenCalled();
  });
});
