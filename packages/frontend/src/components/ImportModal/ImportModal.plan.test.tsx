/**
 * ImportModal 计划包分支（子任务 2）正交用例 J01–J12。
 *
 * 维度：包类型 × 预览字段缺失 × 父下拉显隐 × 冲突 × 导入结果 × 设备 × 文件校验。
 * 用例矩阵见 plan/tmp/2026-09-26-plan-import-frontend-orthogonal.md §3.1。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import { ImportModal } from "./ImportModal.js";
import type { PlanForkResult, PlanImportPreview } from "@knowledge-world/shared";

let isMobile = false;
let previewImpl: (() => Promise<PlanImportPreview>) | null = null;
let importImpl: (() => Promise<PlanForkResult>) | null = null;

const importCalls: Array<{ userId: string; parentId: string; blob: unknown; idPrefix?: string }> = [];
const mapNodes: Record<string, { id: string; label: string; children: string[]; parent?: string; has_html: boolean }> = {};

vi.mock("../../services/api/index.js", () => ({
  apiPreviewImport: vi.fn(() => {
    if (previewImpl) return previewImpl();
    return Promise.resolve({ root_id: "x", root_label: "X", node_count: 1, html_count: 1, conflicts: [], proposed_id_map: {} });
  }),
  apiImportSubtree: vi.fn((userId: string, parentId: string, blob: unknown, idPrefix?: string) => {
    importCalls.push({ userId, parentId, blob, idPrefix });
    if (importImpl) return importImpl();
    return Promise.resolve({ id_map: {}, imported_count: 0, html_count: 0 });
  }),
  apiGetMap: vi.fn(() => Promise.resolve({ nodes: mapNodes })),
}));

vi.mock("../../contexts/DeviceContext.js", () => ({
  useIsMobile: () => isMobile,
}));

vi.mock("../../services/config.js", () => ({
  getUserId: () => "testuser",
}));

beforeEach(() => {
  isMobile = false;
  previewImpl = null;
  importImpl = null;
  importCalls.length = 0;
  for (const k of Object.keys(mapNodes)) delete mapNodes[k];
  mapNodes["math"] = { id: "math", label: "数学", children: [], has_html: false };
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderModal(onImportComplete = vi.fn()): { onImportComplete: ReturnType<typeof vi.fn> } {
  render(
    <ImportModal open onClose={() => {}} onImportComplete={onImportComplete} />,
  );
  return { onImportComplete };
}

/** 走完"选文件 → 预览"两步 */
async function pickFile(): Promise<void> {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  const file = new File(["zip-bytes"], "plan.zip", { type: "application/zip" });
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  fireEvent.change(input);
  await screen.findByRole("button", { name: "确认导入" });
}

function planPreview(overrides: Partial<PlanImportPreview> = {}): PlanImportPreview {
  return {
    root_id: "plan-plan-src",
    root_label: "勾股定理",
    node_count: 3,
    html_count: 2,
    conflicts: [],
    proposed_id_map: {},
    kind: "plan-with-pages",
    plan_goal: "学习勾股定理",
    plan_status: "active",
    plan_concept_count: 2,
    plan_application_count: 1,
    plan_extension_count: 3,
    plan_id_action: "reuse-id",
    ...overrides,
  };
}

describe("ImportModal 计划包分支（J01–J04、J12）", () => {
  it("J01 kind=plan → 计划标题与计划文案，且**不渲染父下拉与 ID 前缀**", async () => {
    previewImpl = () => Promise.resolve(planPreview({ kind: "plan", node_count: 0, html_count: 0 }));
    renderModal();
    await pickFile();

    expect(screen.getByText("导入学习计划")).toBeInTheDocument();
    expect(screen.getByTestId("import-plan-preview")).toHaveTextContent("学习勾股定理");
    expect(screen.queryByTestId("import-parent-select")).toBeNull();
    expect(screen.queryByTestId("import-id-prefix")).toBeNull();
    expect(screen.queryByTestId("import-plan-pages")).toBeNull();
  });

  it("J02 kind=plan-with-pages → 计划文案 + 页面行 + **保留**父下拉（label 改容器口径）", async () => {
    previewImpl = () => Promise.resolve(planPreview());
    renderModal();
    await pickFile();

    expect(screen.getByText("导入学习计划")).toBeInTheDocument();
    expect(screen.getByTestId("import-plan-pages")).toHaveTextContent("3 个页面");
    expect(screen.getByTestId("import-plan-pages")).toHaveTextContent("勾股定理");
    expect(screen.getByTestId("import-parent-select")).toBeInTheDocument();
    expect(screen.getByText("容器放到：")).toBeInTheDocument();
    expect(screen.getByTestId("import-id-prefix")).toBeInTheDocument();
  });

  it("J03 子树包（无 kind）→ 走既有渲染，父下拉用老 label（零回归）", async () => {
    previewImpl = () => Promise.resolve({
      root_id: "algebra", root_label: "代数", node_count: 2, html_count: 1,
      conflicts: [], proposed_id_map: {},
    });
    renderModal();
    await pickFile();

    expect(screen.getByText("导入知识节点")).toBeInTheDocument();
    expect(screen.getByText("挂载到父节点：")).toBeInTheDocument();
    expect(screen.getByTestId("import-parent-select")).toBeInTheDocument();
    expect(screen.queryByTestId("import-plan-preview")).toBeNull();
  });

  it("J12 kind 存在但 plan_* 全缺省 → 用空值兜底，不渲染 undefined", async () => {
    previewImpl = () => Promise.resolve({
      root_id: "p", root_label: "容器", node_count: 0, html_count: 0,
      conflicts: [], proposed_id_map: {}, kind: "plan",
    });
    renderModal();
    await pickFile();

    const line = screen.getByTestId("import-plan-preview");
    expect(line.textContent).not.toContain("undefined");
    expect(line.textContent).toContain("0 个概念");
  });
});

describe("ImportModal 确认导入（J05/J06）", () => {
  it("J05 纯计划包 → 父节点固定传 root（计划不挂树）", async () => {
    previewImpl = () => Promise.resolve(planPreview({ kind: "plan", node_count: 0 }));
    renderModal();
    await pickFile();

    fireEvent.click(screen.getByRole("button", { name: "确认导入" }));

    await waitFor(() => expect(importCalls).toHaveLength(1));
    expect(importCalls[0]!.parentId).toBe("root");
    expect(importCalls[0]!.idPrefix).toBeUndefined();
  });

  it("J06 含页面包 → 用户改父/前缀后可直接导入，导入前以当前参数刷新绑定", async () => {
    // 父下拉只列"根节点"（无 parent 的节点），故这里给一个顶层节点
    mapNodes["algebra"] = { id: "algebra", label: "代数", children: [], has_html: true };
    previewImpl = () => Promise.resolve(planPreview());
    renderModal();
    await pickFile();

    fireEvent.change(screen.getByTestId("import-parent-select"), { target: { value: "algebra" } });
    fireEvent.change(screen.getByTestId("import-id-prefix"), { target: { value: "imp-" } });
    // 不等待后台防抖预览：点击后应先以当前父/前缀取新绑定，再导入。
    // 否则后台预览失败/未返回会永久挡住导入（link-prerequisite E6 的回归）。
    fireEvent.click(screen.getByRole("button", { name: "确认导入" }));

    await waitFor(() => expect(importCalls).toHaveLength(1));
    expect(importCalls[0]!.parentId).toBe("algebra");
    expect(importCalls[0]!.idPrefix).toBe("imp-");
  });
});

describe("ImportModal 既有行为零回归（J07–J11）", () => {
  it("J07 冲突 >5 → 只列前 5 并提示还有更多", async () => {
    const conflicts = ["a", "b", "c", "d", "e", "f", "g"];
    previewImpl = () => Promise.resolve({
      root_id: "algebra", root_label: "代数", node_count: 7, html_count: 0,
      conflicts, proposed_id_map: Object.fromEntries(conflicts.map((c) => [c, `${c}-n2`])),
    });
    renderModal();
    await pickFile();

    expect(screen.getByText(/7 个 ID 冲突/)).toBeInTheDocument();
    expect(screen.getByText(/等 7 个/)).toBeInTheDocument();
  });

  it("J08 非 zip 文件 → 报文件格式错且不调预览接口", async () => {
    const { apiPreviewImport } = await import("../../services/api/index.js");
    renderModal();
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(["x"], "notes.txt", { type: "text/plain" });
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    fireEvent.change(input);

    await waitFor(() => expect(screen.getByText(/文件格式无效/)).toBeInTheDocument());
    expect(apiPreviewImport).not.toHaveBeenCalled();
  });

  it("J09 预览失败 → 报错并停在选文件步", async () => {
    previewImpl = () => Promise.reject(new Error("bad package"));
    renderModal();
    await pickFile().catch(() => { /* 停在选文件步，按钮不会出现 */ });

    expect(screen.getByText("bad package")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "确认导入" })).toBeNull();
  });

  it("J10 导入失败 → 报错并回到预览步（可换包重试）", async () => {
    previewImpl = () => Promise.resolve(planPreview());
    importImpl = () => Promise.reject(new Error("plan write failed"));
    renderModal();
    await pickFile();

    fireEvent.click(screen.getByRole("button", { name: "确认导入" }));

    await waitFor(() => expect(screen.getByText("plan write failed")).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "确认导入" })).toBeInTheDocument();
    expect(screen.getByTestId("import-plan-preview")).toBeInTheDocument();
  });

  it("J11 移动端 → 同一套分支渲染与调用", async () => {
    isMobile = true;
    previewImpl = () => Promise.resolve(planPreview({ kind: "plan", node_count: 0 }));
    renderModal();
    await pickFile();

    expect(screen.getByText("导入学习计划")).toBeInTheDocument();
    expect(screen.queryByTestId("import-parent-select")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "确认导入" }));
    await waitFor(() => expect(importCalls).toHaveLength(1));
    expect(importCalls[0]!.parentId).toBe("root");
  });

  it("J11b 移动端含页面包 → 父下拉同样保留（两端一致）", async () => {
    isMobile = true;
    previewImpl = () => Promise.resolve(planPreview());
    renderModal();
    await pickFile();

    expect(screen.getByTestId("import-parent-select")).toBeInTheDocument();
    expect(screen.getByTestId("import-plan-pages")).toBeInTheDocument();
  });
});

describe("ImportModal 边界与竞态（J13–J20）", () => {
  it("J13 预览在途时关闭弹窗 → 结果返回后重开不残留（竞态，评审修复）", async () => {
    let resolvePreview!: (v: PlanImportPreview) => void;
    previewImpl = () => new Promise((r) => { resolvePreview = r; });

    const { rerender } = render(<ImportModal open onClose={() => {}} onImportComplete={vi.fn()} />);
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(["z"], "plan.zip", { type: "application/zip" });
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    fireEvent.change(input);

    // 预览未返回时点遮罩关闭
    fireEvent.click(document.querySelector('div[style*="position: fixed"]') as HTMLElement);
    rerender(<ImportModal open={false} onClose={() => {}} onImportComplete={vi.fn()} />);
    // 关闭之后才返回
    resolvePreview(planPreview({ kind: "plan" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "确认导入" })).toBeNull());
    // 重新打开：应回到选文件步，不得显示上一次的在途预览（否则会误用旧 zip 导入）
    rerender(<ImportModal open onClose={() => {}} onImportComplete={vi.fn()} />);

    expect(screen.queryByTestId("import-plan-preview")).toBeNull();
    expect(screen.queryByRole("button", { name: "确认导入" })).toBeNull();
    expect(document.querySelector('input[type="file"]')).toBeInTheDocument();
  });

  it("J14 导入成功但 onImportComplete 抛错 → 弹窗仍关闭，不谎报失败", async () => {
    previewImpl = () => Promise.resolve(planPreview({ kind: "plan" }));
    importImpl = () => Promise.resolve({ id_map: {}, imported_count: 0, html_count: 0, kind: "plan" });
    const onComplete = vi.fn(() => { throw new Error("callback boom"); });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      render(<ImportModal open onClose={() => {}} onImportComplete={onComplete} />);
      await pickFile();
      fireEvent.click(screen.getByRole("button", { name: "确认导入" }));

      await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
      expect(screen.queryByText(/callback boom/)).toBeNull();
      expect(screen.queryByRole("button", { name: "确认导入" })).toBeNull();
    } finally {
      errSpy.mockRestore();
    }
  });

  it("J15 显式 kind=subtree 与缺省 kind 渲染等价（老契约锁定）", async () => {
    previewImpl = () => Promise.resolve({
      root_id: "algebra", root_label: "代数", node_count: 2, html_count: 1,
      conflicts: [], proposed_id_map: {}, kind: "subtree",
    });
    renderModal();
    await pickFile();

    expect(screen.getByText("导入知识节点")).toBeInTheDocument();
    expect(screen.getByText("挂载到父节点：")).toBeInTheDocument();
    expect(screen.queryByTestId("import-plan-preview")).toBeNull();
  });

  it("J16 含页面包 node_count/root_label 缺省 → 不渲染 undefined", async () => {
    previewImpl = () => Promise.resolve(planPreview({
      node_count: undefined as unknown as number,
      root_label: undefined as unknown as string,
    }));
    renderModal();
    await pickFile();

    expect(screen.getByTestId("import-plan-pages").textContent).not.toContain("undefined");
  });

  it("J17 kind 为未知值（如大写 PLAN）→ 安全按子树渲染，不炸", async () => {
    previewImpl = () => Promise.resolve({
      root_id: "algebra", root_label: "代数", node_count: 1, html_count: 1,
      conflicts: [], proposed_id_map: {},
      // 未知包类型（协议扩展 / 大小写不符）：缺省按 subtree 处理
      kind: "PLAN" as unknown as PlanImportPreview["kind"],
    });
    renderModal();
    await pickFile();

    expect(screen.getByText("导入知识节点")).toBeInTheDocument();
    expect(screen.getByTestId("import-parent-select")).toBeInTheDocument();
    expect(screen.queryByTestId("import-plan-preview")).toBeNull();
  });

  it("J18 预览抛非 Error → 用失败兜底文案，不渲染 undefined", async () => {
    previewImpl = () => Promise.reject("raw string failure");
    renderModal();
    await pickFile().catch(() => { /* 停在选文件步，确认按钮不出现 */ });

    expect(screen.getByText("文件解析失败")).toBeInTheDocument();
    expect(screen.queryByText(/undefined/)).toBeNull();
  });

  it("J19 设过父节点/ID 前缀后取消重开（换包类型）→ 复位无残留", async () => {
    mapNodes["algebra"] = { id: "algebra", label: "代数", children: [], has_html: true };
    previewImpl = () => Promise.resolve(planPreview());
    const { rerender } = render(<ImportModal open onClose={() => {}} onImportComplete={vi.fn()} />);
    await pickFile();
    fireEvent.change(screen.getByTestId("import-parent-select"), { target: { value: "algebra" } });
    fireEvent.change(screen.getByTestId("import-id-prefix"), { target: { value: "imp-" } });
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    rerender(<ImportModal open={false} onClose={() => {}} onImportComplete={vi.fn()} />);

    // 换成纯计划包重开：旧父节点/前缀必须已复位，确认导入固定传 root
    previewImpl = () => Promise.resolve(planPreview({ kind: "plan" }));
    rerender(<ImportModal open onClose={() => {}} onImportComplete={vi.fn()} />);
    await pickFile();
    fireEvent.click(screen.getByRole("button", { name: "确认导入" }));

    await waitFor(() => expect(importCalls).toHaveLength(1));
    expect(importCalls[0]!.parentId).toBe("root");
    expect(importCalls[0]!.idPrefix).toBeUndefined();
  });

  it("J20 连点确认 → 只发起一次导入（进入 importing 步后按钮消失）", async () => {
    let resolveImport!: (v: PlanForkResult) => void;
    previewImpl = () => Promise.resolve(planPreview({ kind: "plan" }));
    importImpl = () => new Promise((r) => { resolveImport = r; });
    renderModal();
    await pickFile();

    const confirm = screen.getByRole("button", { name: "确认导入" });
    fireEvent.click(confirm);
    // 第二次点同一个（可能已脱离 DOM 的）按钮：不得再次调用导入接口
    fireEvent.click(confirm);
    // 导入前会按当前参数重取预览绑定，导入调用是异步的
    await waitFor(() => expect(importCalls).toHaveLength(1));
    expect(importCalls).toHaveLength(1);

    resolveImport({ id_map: {}, imported_count: 0, html_count: 0, kind: "plan" });
  });

  it("J21 导入在途时关闭弹窗 → 迟到成功不通知上层（D1 竞态修复）", async () => {
    let resolveImport!: (v: PlanForkResult) => void;
    previewImpl = () => Promise.resolve(planPreview({ kind: "plan" }));
    importImpl = () => new Promise((r) => { resolveImport = r; });
    const onImportComplete = vi.fn();
    render(<ImportModal open onClose={() => {}} onImportComplete={onImportComplete} />);
    await pickFile();

    fireEvent.click(screen.getByRole("button", { name: "确认导入" }));
    await waitFor(() => expect(importCalls).toHaveLength(1));
    expect(importCalls).toHaveLength(1);
    // 导入在途时点遮罩关闭（handleClose 作废代际）
    fireEvent.click(document.querySelector('div[style*="position: fixed"]') as HTMLElement);
    // 关闭后迟到成功：不得再通知上层
    resolveImport({ id_map: {}, imported_count: 0, html_count: 0, kind: "plan" });
    await new Promise((r) => setTimeout(r, 50));
    expect(onImportComplete).not.toHaveBeenCalled();
    // 弹窗已复位到选文件步，可重新选包
    expect(document.querySelector('input[type="file"]')).toBeInTheDocument();
  });

  it("J22 预览缺 conflicts/proposed_id_map → 不白屏不渲染 undefined（D2 兜底）", async () => {
    previewImpl = () => Promise.resolve(planPreview({
      conflicts: undefined as unknown as [],
      proposed_id_map: undefined as unknown as Record<string, string>,
    }));
    renderModal();
    await pickFile();

    expect(screen.getByRole("button", { name: "确认导入" })).toBeInTheDocument();
    expect(screen.queryByText(/undefined/)).toBeNull();
  });

  it("J23 预览 dead_links>0 渲染变纯文本警告；=0/缺省不渲染", async () => {
    previewImpl = () => Promise.resolve(planPreview({ dead_links: 2 }));
    renderModal();
    await pickFile();
    expect(screen.getByTestId("import-dead-links-warn")).toHaveTextContent("2");

    cleanup();
    previewImpl = () => Promise.resolve(planPreview({ dead_links: 0 }));
    renderModal();
    await pickFile();
    expect(screen.queryByTestId("import-dead-links-warn")).toBeNull();
  });

  it("J24 改父节点后预览带 parent_id 重发", async () => {
    const { apiPreviewImport } = await import("../../services/api/index.js");
    mapNodes["algebra"] = { id: "algebra", label: "代数", children: [], has_html: true };
    previewImpl = () => Promise.resolve(planPreview());
    renderModal();
    await pickFile();
    fireEvent.change(screen.getByTestId("import-parent-select"), { target: { value: "algebra" } });

    await waitFor(() => expect(apiPreviewImport).toHaveBeenCalledWith(
      "testuser",
      expect.anything(),
      expect.objectContaining({ parent_id: "algebra" }),
    ));
  });

  it("J25 预览 parent_fallback 预告行渲染", async () => {
    previewImpl = () => Promise.resolve(planPreview({ parent_fallback: true }));
    renderModal();
    await pickFile();

    expect(screen.getByTestId("import-parent-fallback-warn")).toHaveTextContent("根目录");
  });

  it("J26 父组件直接关（open=false）重开 → 回选文件步无残留", async () => {
    previewImpl = () => Promise.resolve(planPreview());
    const { rerender } = render(<ImportModal open onClose={() => {}} onImportComplete={vi.fn()} />);
    await pickFile();
    expect(screen.getByRole("button", { name: "确认导入" })).toBeInTheDocument();

    // 不点取消/遮罩：父组件直接卸载式关闭
    rerender(<ImportModal open={false} onClose={() => {}} onImportComplete={vi.fn()} />);
    rerender(<ImportModal open onClose={() => {}} onImportComplete={vi.fn()} />);

    expect(screen.queryByTestId("import-plan-preview")).toBeNull();
    expect(screen.queryByRole("button", { name: "确认导入" })).toBeNull();
    expect(document.querySelector('input[type="file"]')).toBeInTheDocument();
  });
});
