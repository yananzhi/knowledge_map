/**
 * useLayoutState 批量删除 409 连带确认（V15 软链接）。
 *
 * 直接驱动真实 hook：handleBatchDelete 在后端报 HAS_REFERRERS 时，
 * 用 confirm 列出引用者，用户确认后带 force 重试。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act, cleanup, screen, fireEvent } from "@testing-library/react";
import React from "react";
import { useLayoutState } from "./useLayoutState.js";
import { AppDialogHost } from "../AppDialog/index.js";
import { DeviceContext } from "../../contexts/DeviceContext.js";
import { DeploymentModeContext } from "../../contexts/DeploymentModeContext.js";
import { apiBatchDeleteNodes, apiGetMap } from "../../services/api/index.js";
import { deleteNoteDraftsForNote } from "../../services/notes/draft-store.js";

vi.mock("../../services/notes/draft-store.js", () => ({
  deleteNoteDraftsForNote: vi.fn(async () => {}),
}));

vi.mock("../../services/api/index.js", () => ({
  apiBatchDeleteNodes: vi.fn(),
  apiExportSubtree: vi.fn().mockResolvedValue({}),
  apiExportFullMap: vi.fn().mockResolvedValue({}),
  apiRevertToCommit: vi.fn().mockResolvedValue({ success: true, warnings: [] }),
  apiListCommits: vi.fn().mockResolvedValue({ commits: [] }),
  apiGetNodeGuidance: vi.fn().mockResolvedValue({ words: [], is_fallback: true, node_label: "x", generated_at: "", generated_for: {} }),
  apiCheckGitStatus: vi.fn().mockResolvedValue({ gitAvailable: false }),
  apiSearchContent: vi.fn().mockResolvedValue([]),
  apiGetPageVersions: vi.fn().mockResolvedValue({}),
  apiGetViewState: vi.fn().mockResolvedValue({ viewState: {} }),
  apiPutViewState: vi.fn().mockImplementation(async () => ({ viewState: {} })),
  getDefaultBaseUrl: vi.fn().mockReturnValue(""),
  apiGetMapRevision: vi.fn().mockResolvedValue(0),
  apiGetMap: vi.fn().mockResolvedValue({ id: "root", label: "root", children: [], nodes: {} }),
  parseHasReferrersError: vi.fn((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    const m = msg.match(/Request failed: 409 ([\s\S]*)$/);
    if (!m) return null;
    try {
      const body = JSON.parse(m[1]) as { code?: string; referrers?: unknown[]; revision?: number };
      if (body.code === "HAS_REFERRERS" && Array.isArray(body.referrers)) {
        return { referrers: body.referrers, revision: typeof body.revision === "number" ? body.revision : undefined };
      }
      return null;
    } catch {
      return null;
    }
  }),
}));

function wrapper({ children }: { children: React.ReactNode }): React.ReactElement {
  return (
    <DeviceContext.Provider value="desktop">
      <DeploymentModeContext.Provider value="server">
        <AppDialogHost />
        {children}
      </DeploymentModeContext.Provider>
    </DeviceContext.Provider>
  );
}

describe("handleBatchDelete 409 Referrers 确认", () => {
  beforeEach(() => {
    vi.mocked(apiBatchDeleteNodes).mockReset();
    vi.mocked(deleteNoteDraftsForNote).mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  it("409 附引用清单+revision → 弹窗列出引用者 → 确认后带名单+基线 force 重试", async () => {
    const confirmSpy = vi.spyOn(window, "confirm");
    const referrers = [{ linkId: "l1", parentId: "p", parentLabel: "固体压强", linkLabel: "前置：密度" }];
    vi.mocked(apiBatchDeleteNodes)
      .mockRejectedValueOnce(new Error(`Request failed: 409 ${JSON.stringify({ error: "HAS_REFERRERS", code: "HAS_REFERRERS", referrers, revision: 7 })}`))
      .mockResolvedValueOnce({ ok: true, deleted_count: 2, explicit_count: 1, cascade_count: 1, commit_hash: null });

    const { result } = renderHook(() => useLayoutState({ onLogout: () => {} }), { wrapper });
    act(() => {
      result.current.setSelectedNodeIds(new Set(["math-density"]));
    });
    let pending: Promise<void> | undefined;
    act(() => {
      pending = result.current.handleBatchDelete();
    });

    const msg = await screen.findByTestId("app-dialog-message");
    expect(msg.textContent).toContain("前置：密度");
    fireEvent.click(screen.getByTestId("app-dialog-confirm"));
    await act(async () => {
      await pending;
    });

    expect(confirmSpy).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
    expect(apiBatchDeleteNodes).toHaveBeenCalledTimes(2);
    expect(vi.mocked(apiBatchDeleteNodes).mock.calls[1]).toEqual(["default", ["math-density"], undefined, 7, ["l1"]]);
  });

  it("force 重试撞上 revision_conflict → 刷新地图并告警（名单已过期，不硬来）", async () => {
    const alertSpy = vi.spyOn(window, "alert");
    const referrers = [{ linkId: "l1", parentId: "p", parentLabel: "固体压强", linkLabel: "前置：密度" }];
    try {
      vi.mocked(apiBatchDeleteNodes)
        .mockRejectedValueOnce(new Error(`Request failed: 409 ${JSON.stringify({ error: "HAS_REFERRERS", code: "HAS_REFERRERS", referrers, revision: 7 })}`))
        .mockRejectedValueOnce(new Error(`Request failed: 409 ${JSON.stringify({ error: "revision_conflict", current_revision: 9 })}`));

      const { result } = renderHook(() => useLayoutState({ onLogout: () => {} }), { wrapper });
      act(() => {
        result.current.setSelectedNodeIds(new Set(["math-density"]));
      });
      let pending: Promise<void> | undefined;
      act(() => {
        pending = result.current.handleBatchDelete();
      });

      await screen.findByTestId("app-dialog-confirm");
      fireEvent.click(screen.getByTestId("app-dialog-confirm"));
      await act(async () => {
        await pending;
      });

      expect(apiBatchDeleteNodes).toHaveBeenCalledTimes(2);
      const alertMessage = await screen.findByTestId("app-dialog-message");
      expect(alertMessage.textContent).toContain("revision_conflict");
      expect(alertSpy).not.toHaveBeenCalled();
    } finally {
      alertSpy.mockRestore();
    }
  });

  it("confirm 取消 → 不重试", async () => {
    const referrers = [{ linkId: "l1", parentId: "p", parentLabel: "固体压强", linkLabel: "前置：密度" }];
    vi.mocked(apiBatchDeleteNodes).mockRejectedValueOnce(
      new Error(`Request failed: 409 ${JSON.stringify({ error: "HAS_REFERRERS", code: "HAS_REFERRERS", referrers })}`),
    );

    const { result } = renderHook(() => useLayoutState({ onLogout: () => {} }), { wrapper });
    act(() => {
      result.current.setSelectedNodeIds(new Set(["math-density"]));
    });
    let pending: Promise<void> | undefined;
    act(() => {
      pending = result.current.handleBatchDelete();
    });

    await screen.findByTestId("app-dialog-cancel");
    fireEvent.click(screen.getByTestId("app-dialog-cancel"));
    await act(async () => {
      await pending;
    });

    expect(apiBatchDeleteNodes).toHaveBeenCalledTimes(1);
  });

  it("clears drafts for deleted real notes including descendants, but not link projections", async () => {
    vi.mocked(apiGetMap).mockResolvedValueOnce({
      id: "root",
      label: "root",
      children: [{ id: "parent", label: "Parent", ref: "nodes/parent/node.json" }],
      nodes: {
        parent: {
          id: "parent",
          label: "Parent",
          children: ["child-note", "link-note"],
          node_type: "knowledge",
          is_link: false,
          has_note: false,
          has_html: false,
          html_files: [],
        },
        "child-note": {
          id: "child-note",
          label: "Child",
          children: [],
          node_type: "page:note",
          note_uid: "uid-child",
          is_link: false,
          has_note: true,
          has_html: false,
          html_files: [],
        },
        "link-note": {
          id: "link-note",
          label: "Link",
          children: [],
          node_type: "page:note",
          note_uid: "uid-link",
          link_target: "child-note",
          is_link: true,
          has_note: true,
          has_html: false,
          html_files: [],
        },
      },
    } as never);
    vi.mocked(apiBatchDeleteNodes).mockResolvedValueOnce({
      ok: true,
      deleted_count: 3,
      explicit_count: 1,
      cascade_count: 2,
      commit_hash: null,
    });

    const { result } = renderHook(() => useLayoutState({ onLogout: () => {} }), { wrapper });
    act(() => {
      result.current.setSelectedNodeIds(new Set(["parent"]));
    });
    await act(async () => {
      await result.current.handleBatchDelete();
    });

    expect(deleteNoteDraftsForNote).toHaveBeenCalledTimes(1);
    expect(deleteNoteDraftsForNote).toHaveBeenCalledWith(expect.objectContaining({
      noteUid: "uid-child",
    }));
  });
});
