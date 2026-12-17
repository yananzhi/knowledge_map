import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import { TransferModal } from "./TransferModal.js";
import type { MapOperationPreview } from "@knowledge-world/shared";

const previewCalls: Array<Record<string, unknown>> = [];
const confirmCalls: Array<{ operationId: string; token: string }> = [];
const cancelCalls: string[] = [];
let previewError: Error | null = null;
let previewDelayMs = 0;

function preview(overrides: Partial<MapOperationPreview> = {}): MapOperationPreview {
  return {
    version: 1,
    operation_id: "op-1",
    preview_token: "token-1",
    type: "copy",
    source_map_id: "map-a",
    target_map_id: "map-b",
    parent_id: "root",
    request_digest: "d",
    summary: "从「数学」复制 2 个节点到「函数专题」",
    effects: [{ kind: "create", label: "目标新增 2 个节点", count: 2, details: [] }],
    facts: [],
    warnings: [],
    handler_input: {},
    objects: [],
    created_at: "2026-01-01T00:00:00.000Z",
    expires_at: "2099-01-01T00:00:00.000Z",
    ...overrides,
  };
}

vi.mock("../../services/api/index.js", () => ({
  apiListMaps: vi.fn(() =>
    Promise.resolve({
      layout: "v1",
      maps: [
        { id: "map-a", name: "数学", status: "active" },
        { id: "map-b", name: "函数专题", status: "active" },
      ],
    }),
  ),
  apiGetMapExplicit: vi.fn(() =>
    Promise.resolve({
      nodes: {
        root: { id: "root", label: "根", children: ["p"], has_html: false },
        p: { id: "p", label: "父", parent: "root", children: [], has_html: false },
      },
    }),
  ),
  apiPreviewOperation: vi.fn((_userId: string, input: Record<string, unknown>) => {
    previewCalls.push(input);
    if (previewError) return Promise.reject(previewError);
    const result = {
      preview: preview({ type: input.type as "copy" | "move" }),
      operation: { operation_id: "op-1", status: "prepared" },
    };
    if (previewDelayMs > 0) {
      return new Promise((resolve) => setTimeout(() => resolve(result), previewDelayMs));
    }
    return Promise.resolve(result);
  }),
  apiConfirmOperation: vi.fn((_userId: string, operationId: string, token: string) => {
    confirmCalls.push({ operationId, token });
    return Promise.resolve({ status: "completed", operation: { operation_id: operationId }, differences: [] });
  }),
  apiCancelOperation: vi.fn((_userId: string, operationId: string) => {
    cancelCalls.push(operationId);
    return Promise.resolve({ operation: { operation_id: operationId } });
  }),
}));

vi.mock("../../contexts/DeviceContext.js", () => ({
  useIsMobile: () => false,
}));

vi.mock("../../contexts/MapContext.js", () => ({
  useMapsOptional: () => ({
    userId: "testuser",
    currentMapId: "map-a",
    maps: [],
    selectMap: vi.fn(),
    refresh: vi.fn(),
  }),
}));

vi.mock("../../services/config.js", () => ({
  getUserId: () => "testuser",
}));

beforeEach(() => {
  previewCalls.length = 0;
  confirmCalls.length = 0;
  cancelCalls.length = 0;
  previewError = null;
  previewDelayMs = 0;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("TransferModal F07/F08", () => {
  it("展示目标地图/父节点/预览摘要，确认携带 token", async () => {
    const onComplete = vi.fn();
    render(
      <TransferModal open nodeIds={["function"]} onClose={() => {}} onComplete={onComplete} />,
    );
    await screen.findByTestId("transfer-preview");
    expect(screen.getByTestId("transfer-target-map")).toHaveValue("map-b");
    expect(screen.getByTestId("transfer-preview")).toHaveTextContent("2 个节点");
    fireEvent.click(screen.getByRole("button", { name: "确认复制" }));
    await waitFor(() => expect(confirmCalls).toEqual([{ operationId: "op-1", token: "token-1" }]));
    expect(onComplete).toHaveBeenCalledWith("op-1");
  });

  it("切换移入后重新预览 type=move", async () => {
    render(<TransferModal open nodeIds={["function"]} onClose={() => {}} />);
    await screen.findByTestId("transfer-preview");
    fireEvent.click(screen.getByRole("button", { name: "移入" }));
    await waitFor(() => {
      expect(previewCalls.some((call) => call.type === "move")).toBe(true);
    });
  });

  it("预览失败显示错误，不显示确认结果", async () => {
    previewError = new Error("目标父节点不存在");
    render(<TransferModal open nodeIds={["function"]} onClose={() => {}} />);
    expect(await screen.findByTestId("transfer-error")).toHaveTextContent("目标父节点不存在");
  });

  // 评审回归（并发）：父组件传的是内联数组字面量，内容不变的重渲染
  // 不应重复发起预览（否则每次渲染都堆积一条 prepared 操作记录）。
  it("评审回归：nodeIds 内容不变的父级重渲染不重复预览", async () => {
    let rerender!: (ui: React.ReactElement) => void;
    const Wrapper = ({ label }: { label: string }) => (
      <div data-testid={`wrapper-${label}`}>
        <TransferModal open nodeIds={["function"]} onClose={() => {}} />
      </div>
    );
    const view = render(<Wrapper label="a" />);
    rerender = view.rerender;
    await screen.findByTestId("transfer-preview");
    const before = previewCalls.length;
    rerender(<Wrapper label="b" />);
    rerender(<Wrapper label="c" />);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(previewCalls.length).toBe(before);
  });

  // 评审回归（并发）：慢响应下 busy 变化不应把已发出的预览判为 cancelled。
  it("评审回归：慢预览响应仍应展示预览结果", async () => {
    previewDelayMs = 120;
    render(<TransferModal open nodeIds={["function"]} onClose={() => {}} />);
    await waitFor(
      () => expect(screen.getByTestId("transfer-preview")).toBeInTheDocument(),
      { timeout: 3000 },
    );
  });

  // P2-3b：换模式后新预览到达前展示刷新标记，旧预览置灰；到达后标记消失。
  it("P2-3b：重预览期间展示刷新标记，完成后消失", async () => {
    previewDelayMs = 300;
    render(<TransferModal open nodeIds={["function"]} onClose={() => {}} />);
    await screen.findByTestId("transfer-preview");
    expect(screen.queryByTestId("transfer-refreshing")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "移入" }));
    expect(await screen.findByTestId("transfer-refreshing")).toBeInTheDocument();
    expect(screen.getByTestId("transfer-preview")).toHaveStyle({ opacity: "0.5" });
    await waitFor(
      () => expect(screen.queryByTestId("transfer-refreshing")).not.toBeInTheDocument(),
      { timeout: 3000 },
    );
    expect(screen.getByTestId("transfer-preview")).toHaveStyle({ opacity: "1" });
  });
});

describe("TransferModal P2-2a 跨图粘贴初值", () => {
  it("initialMode=move 时首个预览即 move，确认按钮为确认移入", async () => {
    render(
      <TransferModal
        open
        nodeIds={["function"]}
        sourceMapId="map-a"
        initialMode="move"
        onClose={() => {}}
      />,
    );
    await screen.findByTestId("transfer-preview");
    await waitFor(() => {
      expect(previewCalls.length).toBeGreaterThan(0);
      expect(previewCalls[0].type).toBe("move");
    });
    expect(screen.getByRole("button", { name: "确认移入" })).toBeInTheDocument();
  });

  it("initialTargetMapId 在列表内时默认选中它（三图下非首个）", async () => {
    const { apiListMaps } = await import("../../services/api/index.js");
    vi.mocked(apiListMaps).mockResolvedValueOnce({
      layout: "v1",
      maps: [
        { id: "map-a", name: "数学", status: "active" },
        { id: "map-b", name: "函数专题", status: "active" },
        { id: "map-c", name: "物理", status: "active" },
      ],
      compat_map_id: null,
      migration: null,
    } as never);
    render(
      <TransferModal
        open
        nodeIds={["function"]}
        sourceMapId="map-a"
        initialTargetMapId="map-c"
        onClose={() => {}}
      />,
    );
    await screen.findByTestId("transfer-preview");
    expect(screen.getByTestId("transfer-target-map")).toHaveValue("map-c");
  });
});
