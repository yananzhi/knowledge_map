import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import { OperationHistoryDialog } from "./OperationHistoryDialog.js";

const mocks = vi.hoisted(() => ({
  apiListOperations: vi.fn(),
  apiGetOperation: vi.fn(),
  apiPreviewOperation: vi.fn(),
  apiConfirmOperation: vi.fn(),
}));

vi.mock("../../services/api/operations.js", () => ({
  apiListOperations: mocks.apiListOperations,
  apiGetOperation: mocks.apiGetOperation,
  apiPreviewOperation: mocks.apiPreviewOperation,
  apiConfirmOperation: mocks.apiConfirmOperation,
}));

vi.mock("../../contexts/MapContext.js", () => ({
  useMapsOptional: () => ({ userId: "testuser" }),
}));

vi.mock("../../services/config.js", () => ({
  getUserId: () => "testuser",
}));

function opView(over: Record<string, unknown> = {}) {
  return {
    operation: {
      operation_id: "op-1",
      type: "copy",
      status: "completed",
      source_map_id: "map-a",
      target_map_id: "map-b",
      objects: [
        { source_id: "function", target_id: "function-n2", pages: {} },
      ],
      source_commit: null,
      target_commit: null,
      source_snapshot: { status: "recorded", commit: "c1", pending_id: null, updated_at: "2026-01-01T00:00:00.000Z" },
      target_snapshot: { status: "recorded", commit: "c2", pending_id: null, updated_at: "2026-01-01T00:00:00.000Z" },
      summary: "从「数学」复制 1 个节点到「函数专题」",
      error: null,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
      ...over,
    },
    source_map_name: "数学",
    target_map_name: "函数专题",
    has_preview: false,
    preview: null,
  };
}

beforeEach(() => {
  mocks.apiListOperations.mockReset();
  mocks.apiGetOperation.mockReset();
  mocks.apiPreviewOperation.mockReset();
  mocks.apiConfirmOperation.mockReset();
  mocks.apiListOperations.mockResolvedValue({ operations: [opView()], total: 1 });
  mocks.apiGetOperation.mockResolvedValue(opView());
});

describe("OperationHistoryDialog P2-2b", () => {
  it("列表展示类型/摘要/状态，点击进详情", async () => {
    render(<OperationHistoryDialog open onClose={() => {}} />);
    const item = await screen.findByTestId("op-history-item");
    expect(item).toHaveTextContent("复制");
    expect(item).toHaveTextContent("已完成");
    fireEvent.click(item);
    const detail = await screen.findByTestId("op-detail");
    expect(detail).toHaveTextContent("数学 → 函数专题");
    expect(detail).toHaveTextContent("function → function-n2");
  });

  it("空列表展示 empty 文案", async () => {
    mocks.apiListOperations.mockResolvedValue({ operations: [], total: 0 });
    render(<OperationHistoryDialog open onClose={() => {}} />);
    expect(await screen.findByTestId("op-history-empty")).toBeInTheDocument();
  });

  it("已完成 copy 可预览撤销并确认，成功后回列表+通知+onChanged", async () => {
    mocks.apiPreviewOperation.mockResolvedValue({
      preview: {
        preview_token: "token-undo-1",
        summary: "撤销复制：删除 B 的 1 个副本",
        effects: [{ kind: "delete", label: "目标删除 1 个节点", count: 1 }],
        warnings: ["A 不受影响"],
      },
      operation: { operation_id: "op-undo-1" },
    });
    mocks.apiConfirmOperation.mockResolvedValue({ status: "completed" });
    const onChanged = vi.fn();
    const undoEvents: Event[] = [];
    const onUndoEvent = (event: Event) => undoEvents.push(event);
    window.addEventListener("kw:map-operation-undone", onUndoEvent);
    render(<OperationHistoryDialog open onClose={() => {}} onChanged={onChanged} />);
    fireEvent.click(await screen.findByTestId("op-history-item"));
    fireEvent.click(await screen.findByTestId("op-preview-undo"));
    const undoPreview = await screen.findByTestId("op-undo-preview");
    expect(undoPreview).toHaveTextContent("撤销复制");
    expect(undoPreview).toHaveTextContent("A 不受影响");
    expect(mocks.apiPreviewOperation).toHaveBeenCalledWith("testuser", {
      type: "copy-undo",
      source_map_id: "map-a",
      target_map_id: "map-b",
      parent_id: "root",
      input: { original_operation_id: "op-1" },
    });
    fireEvent.click(screen.getByTestId("op-confirm-undo"));
    await waitFor(() => {
      expect(mocks.apiConfirmOperation).toHaveBeenCalledWith("testuser", "op-undo-1", "token-undo-1");
    });
    expect(await screen.findByTestId("op-history-notice")).toHaveTextContent("撤销完成");
    expect(onChanged).toHaveBeenCalled();
    expect(undoEvents).toHaveLength(1);
    window.removeEventListener("kw:map-operation-undone", onUndoEvent);
  });

  it("撤销预览被拦时展示服务端解释", async () => {
    mocks.apiPreviewOperation.mockRejectedValue(new Error("目标已被编辑，撤销将覆盖新内容"));
    render(<OperationHistoryDialog open onClose={() => {}} />);
    fireEvent.click(await screen.findByTestId("op-history-item"));
    fireEvent.click(await screen.findByTestId("op-preview-undo"));
    expect(await screen.findByTestId("op-history-error")).toHaveTextContent("目标已被编辑");
  });

  it("不可撤销类型（zip-import）不显示预览撤销按钮", async () => {
    const zip = opView({ type: "zip-import", operation_id: "op-zip" });
    mocks.apiListOperations.mockResolvedValue({ operations: [zip], total: 1 });
    mocks.apiGetOperation.mockResolvedValue(zip);
    render(<OperationHistoryDialog open onClose={() => {}} />);
    fireEvent.click(await screen.findByTestId("op-history-item"));
    await screen.findByTestId("op-detail");
    expect(screen.queryByTestId("op-preview-undo")).not.toBeInTheDocument();
  });
});
