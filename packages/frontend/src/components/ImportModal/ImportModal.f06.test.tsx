import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import { ImportModal } from "./ImportModal.js";
import type { PlanForkResult, PlanImportPreview } from "@knowledge-world/shared";

let previewImpl: (() => Promise<PlanImportPreview>) | null = null;
const importCalls: Array<{
  userId: string;
  parentId: string;
  idPrefix?: string;
  binding?: { operation_id?: string; preview_token?: string };
}> = [];

vi.mock("../../services/api/index.js", () => ({
  apiPreviewImport: vi.fn(() => {
    if (previewImpl) return previewImpl();
    return Promise.resolve({
      root_id: "x",
      root_label: "X",
      node_count: 1,
      html_count: 1,
      conflicts: [],
      proposed_id_map: {},
    });
  }),
  apiImportSubtree: vi.fn(
    (
      userId: string,
      parentId: string,
      _blob: unknown,
      idPrefix?: string,
      binding?: { operation_id?: string; preview_token?: string },
    ) => {
      importCalls.push({ userId, parentId, idPrefix, binding });
      return Promise.resolve({ id_map: {}, imported_count: 0, html_count: 0 } as PlanForkResult);
    },
  ),
  apiGetMap: vi.fn(() => Promise.resolve({ nodes: {} })),
}));

vi.mock("../../contexts/DeviceContext.js", () => ({
  useIsMobile: () => false,
}));

vi.mock("../../services/config.js", () => ({
  getUserId: () => "testuser",
}));

beforeEach(() => {
  previewImpl = null;
  importCalls.length = 0;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function preview(overrides: Partial<PlanImportPreview> = {}): PlanImportPreview {
  return {
    root_id: "a",
    root_label: "函数",
    node_count: 2,
    html_count: 1,
    conflicts: [],
    proposed_id_map: { a: "a" },
    target_map_id: "map-functions",
    target_map_name: "函数专题",
    parent_id: "root",
    package_digest: "d".repeat(64),
    preview_token: "token-1",
    operation_id: "op-1",
    ignored_personal_files: 2,
    ignored_personal_entries: 3,
    external_refs: ["outside"],
    ...overrides,
  };
}

async function pickFile(): Promise<void> {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  const file = new File(["zip-bytes"], "share.zip", { type: "application/zip" });
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  fireEvent.change(input);
  await screen.findByRole("button", { name: "确认导入" });
}

describe("ImportModal F06 多图绑定", () => {
  it("展示目标地图、忽略的个人记录与包外引用", async () => {
    previewImpl = () => Promise.resolve(preview());
    render(<ImportModal open onClose={() => {}} onImportComplete={() => {}} />);
    await pickFile();

    expect(screen.getByTestId("import-target-map")).toHaveTextContent("函数专题");
    expect(screen.getByTestId("import-ignored-personal")).toHaveTextContent("2");
    expect(screen.getByTestId("import-ignored-personal")).toHaveTextContent("3");
    expect(screen.getByTestId("import-external-refs")).toHaveTextContent("1");
  });

  it("导入时携带 operation_id 与 preview_token", async () => {
    previewImpl = () => Promise.resolve(preview());
    render(<ImportModal open onClose={() => {}} onImportComplete={() => {}} />);
    await pickFile();
    fireEvent.click(screen.getByRole("button", { name: "确认导入" }));

    await vi.waitFor(() => expect(importCalls).toHaveLength(1));
    expect(importCalls[0]?.binding).toEqual({
      operation_id: "op-1",
      preview_token: "token-1",
    });
  });

  it("旧响应没有 F06 字段时不渲染新块（零回归）", async () => {
    previewImpl = () =>
      Promise.resolve({
        root_id: "a",
        root_label: "函数",
        node_count: 1,
        html_count: 1,
        conflicts: [],
        proposed_id_map: {},
      });
    render(<ImportModal open onClose={() => {}} onImportComplete={() => {}} />);
    await pickFile();

    expect(screen.queryByTestId("import-target-map")).toBeNull();
    expect(screen.queryByTestId("import-ignored-personal")).toBeNull();
    expect(screen.queryByTestId("import-external-refs")).toBeNull();
    expect(screen.queryByTestId("import-note-stats")).toBeNull();
  });

  it("shows note package counts and missing/external image warnings", async () => {
    previewImpl = () =>
      Promise.resolve(preview({
        note_count: 2,
        note_asset_count: 3,
        missing_note_assets: 1,
        external_note_images: 4,
      }));
    render(<ImportModal open onClose={() => {}} onImportComplete={() => {}} />);
    await pickFile();

    const stats = screen.getByTestId("import-note-stats");
    expect(stats).toHaveTextContent("2");
    expect(stats).toHaveTextContent("3");
    expect(stats).toHaveTextContent("1");
    expect(stats).toHaveTextContent("4");
  });

  it("explains that a local .md copy has no node manifest and does not call preview", async () => {
    render(<ImportModal open onClose={() => {}} onImportComplete={() => {}} />);
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(["# Local copy"], "note.md", { type: "text/markdown" });
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    fireEvent.change(input);

    expect(await screen.findByText(/本机笔记副本/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "确认导入" })).toBeNull();
  });

  it("recognizes a missing-manifest ZIP preview error as a local note copy", async () => {
    previewImpl = () => Promise.reject(new Error("invalid share package: missing manifest.json"));
    render(<ImportModal open onClose={() => {}} onImportComplete={() => {}} />);
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(["zip-bytes"], "note.zip", { type: "application/zip" });
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    fireEvent.change(input);

    expect(await screen.findByText(/本机笔记副本/)).toBeInTheDocument();
  });
});
