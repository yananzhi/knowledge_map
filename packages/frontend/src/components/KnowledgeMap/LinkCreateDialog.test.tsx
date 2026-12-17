import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import "@testing-library/jest-dom";
import { LinkCreateDialog } from "./LinkCreateDialog.js";
import { apiCreateLink } from "../../services/api/index.js";

vi.mock("../../services/api/index.js", () => ({
  apiCreateLink: vi.fn(),
}));

const NODES = {
  "math-density": { id: "math-density", label: "密度", link_target: null },
  "math-pressure": { id: "math-pressure", label: "压强", link_target: null },
  "l1": { id: "l1", label: "前置", link_target: "math-density" },
} as unknown as Parameters<typeof LinkCreateDialog>[0]["nodes"];

function renderDialog() {
  return render(
    <LinkCreateDialog
      userId="u1"
      parentId="math-pressure"
      parentLabel="压强"
      nodes={NODES}
      onClose={() => {}}
      onCreated={() => {}}
    />,
  );
}

describe("LinkCreateDialog", () => {
  afterEach(() => {
    cleanup();
    vi.mocked(apiCreateLink).mockReset();
  });

  it("候选排除 link 自身与挂载父节点", () => {
    renderDialog();
    expect(screen.getByTestId("link-dialog-option-math-density")).toBeInTheDocument();
    // parent（math-pressure）与 link（l1）不在候选里
    expect(screen.queryByTestId("link-dialog-option-math-pressure")).toBeNull();
    expect(screen.queryByTestId("link-dialog-option-l1")).toBeNull();
  });

  it("搜索过滤 + 确认调 apiCreateLink（空别名回落目标名）", async () => {
    vi.mocked(apiCreateLink).mockResolvedValue({ link_id: "math-density-link" } as never);
    const onCreated = vi.fn();
    render(
      <LinkCreateDialog
        userId="u1"
        parentId="math-pressure"
        parentLabel="压强"
        nodes={NODES}
        onClose={() => {}}
        onCreated={onCreated}
      />,
    );
    fireEvent.change(screen.getByTestId("link-dialog-search"), { target: { value: "密度" } });
    expect(screen.queryByTestId("link-dialog-option-math-density")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("link-dialog-option-math-density"));
    fireEvent.click(screen.getByTestId("link-dialog-confirm"));
    await screen.findByTestId("link-create-dialog");
    expect(apiCreateLink).toHaveBeenCalledWith("u1", "math-pressure", { targetId: "math-density", label: "密度" });
    expect(onCreated).toHaveBeenCalledWith("math-density-link");
  });

  it("未选目标时确认按钮 disabled", () => {
    renderDialog();
    expect((screen.getByTestId("link-dialog-confirm") as HTMLButtonElement).disabled).toBe(true);
  });
});
