import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import "@testing-library/jest-dom";
import type { ChatNoteProposalRef, NoteProposal, NoteScope } from "@knowledge-world/shared";
import type { ActiveNoteChatProvider } from "../../services/notes/note-chat-context.js";
import {
  NoteProposalCard,
  NOTE_PROPOSAL_POLL_INTERVAL_MS,
} from "./NoteProposalCard.js";

const { apiApplyNoteProposal, apiDismissNoteProposal, apiGetNoteProposal } = vi.hoisted(() => ({
  apiApplyNoteProposal: vi.fn(),
  apiDismissNoteProposal: vi.fn(),
  apiGetNoteProposal: vi.fn(),
}));

vi.mock("../../services/api/index.js", () => ({
  apiApplyNoteProposal,
  apiDismissNoteProposal,
  apiGetNoteProposal,
}));

const scope: NoteScope = { userId: "user-1", mapId: "map-1" };
const proposalRef: ChatNoteProposalRef = {
  proposalId: "a86e1d8b-6464-48d6-8b56-b00f74aa7d18",
  kind: "change",
  changeCount: 2,
};

function proposal(status: NoteProposal["status"]): NoteProposal {
  return {
    proposalId: proposalRef.proposalId,
    kind: "change",
    status,
    target: {
      userId: scope.userId,
      mapId: scope.mapId,
      nodeId: "area-notes",
      noteUid: "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced",
    },
    baseRevision: "R0",
    changeCount: 2,
    createdAt: "2026-12-15T00:00:00.000Z",
  };
}

const conflict = {
  id: "conflict-1",
  from: 0,
  to: 1,
  startLine: 0,
  endLine: 1,
  base: "底乘高",
  current: "底 8 乘高 3",
  proposed: "底 × 高 ÷ 2",
};

function conflictProposal(): NoteProposal {
  return {
    ...proposal("needs_review"),
    conflicts: [conflict],
    previewToken: "sha256:preview",
    previewRevision: "R1",
  };
}

function createProposal(status: NoteProposal["status"] = "ready"): NoteProposal {
  return {
    proposalId: proposalRef.proposalId,
    kind: "create",
    status,
    baseRevision: null,
    changeCount: 1,
    createdAt: "2026-12-15T00:00:00.000Z",
    title: "新建笔记",
    parentId: "root",
    parentLabel: "数学",
  };
}

function renderCard() {
  return render(<NoteProposalCard proposal={proposalRef} scope={scope} />);
}

function activeProvider(overrides: Partial<ActiveNoteChatProvider> = {}): ActiveNoteChatProvider {
  return {
    tabId: "note-tab-1",
    scope,
    flush: vi.fn(async () => true),
    getTarget: () => ({
      kind: "existing",
      nodeId: "area-notes",
      noteUid: "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced",
      revision: "R1",
      source: "page",
      intent: "append",
      readOnly: false,
    }),
    refreshFromServer: vi.fn(async () => true),
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("NoteProposalCard status query", () => {
  it("queries the proposal and renders its current status", async () => {
    apiGetNoteProposal.mockResolvedValue(proposal("ready"));
    renderCard();

    await waitFor(() => {
      expect(screen.getByTestId("note-proposal-card")).toHaveAttribute("data-status", "ready");
    });
    expect(apiGetNoteProposal).toHaveBeenCalledWith(scope, proposalRef.proposalId);
  });

  it("polls while the proposal is pending and stops after it becomes ready", async () => {
    vi.useFakeTimers();
    apiGetNoteProposal
      .mockResolvedValueOnce(proposal("pending"))
      .mockResolvedValueOnce(proposal("ready"));
    renderCard();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByTestId("note-proposal-card")).toHaveAttribute("data-status", "pending");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(NOTE_PROPOSAL_POLL_INTERVAL_MS);
    });
    expect(screen.getByTestId("note-proposal-card")).toHaveAttribute("data-status", "ready");
    expect(apiGetNoteProposal).toHaveBeenCalledTimes(2);
  });

  it("offers a manual status refresh after a query failure", async () => {
    apiGetNoteProposal
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(proposal("ready"));
    renderCard();

    await waitFor(() => {
      expect(screen.getByTestId("note-proposal-card")).toHaveAttribute("data-status", "error");
    });
    fireEvent.click(screen.getByTestId("note-proposal-refresh"));
    await waitFor(() => {
      expect(screen.getByTestId("note-proposal-card")).toHaveAttribute("data-status", "ready");
    });
  });

  it("auto-applies a live ready recommendation once and refreshes the note", async () => {
    apiGetNoteProposal.mockResolvedValue(proposal("ready"));
    apiApplyNoteProposal.mockResolvedValue({
      status: "applied",
      proposalId: proposalRef.proposalId,
      requestId: "c05cf879-8e0f-46bc-a2d2-f62f82352d47",
      revision: "R2",
      commit: "commit-2",
      beforeCommit: null,
      changeCount: 2,
      existing: false,
    });
    const provider = activeProvider();
    const onSettled = vi.fn();
    render(
      <NoteProposalCard
        proposal={proposalRef}
        scope={scope}
        autoApply
        activeNoteProvider={provider}
        onAutoApplySettled={onSettled}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("note-proposal-card")).toHaveAttribute("data-status", "applied");
    });
    expect(provider.flush).toHaveBeenCalledTimes(1);
    expect(apiApplyNoteProposal).toHaveBeenCalledTimes(1);
    expect(apiApplyNoteProposal).toHaveBeenCalledWith(
      scope,
      proposalRef.proposalId,
      expect.objectContaining({
        noteUid: "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced",
        baseRevision: "R1",
      }),
    );
    const request = (apiApplyNoteProposal.mock.calls[0]?.[2] ?? {}) as { requestId?: string };
    expect(request.requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    expect(provider.refreshFromServer).toHaveBeenCalledTimes(1);
    expect(onSettled).toHaveBeenCalledWith(proposalRef.proposalId);
  });

  it("does not auto-apply a reloaded ready proposal", async () => {
    apiGetNoteProposal.mockResolvedValue(proposal("ready"));
    renderCard();

    await waitFor(() => {
      expect(screen.getByTestId("note-proposal-card")).toHaveAttribute("data-status", "ready");
    });
    expect(apiApplyNoteProposal).not.toHaveBeenCalled();
  });

  it("shows conflict details when the reloaded proposal needs review", async () => {
    apiGetNoteProposal.mockResolvedValue(conflictProposal());
    renderCard();

    await waitFor(() => {
      expect(screen.getByTestId("note-proposal-card")).toHaveAttribute("data-status", "needs_review");
    });
    const review = screen.getByTestId("note-proposal-conflicts");
    expect(review).toHaveTextContent("第 1 处");
    expect(review).toHaveTextContent("底乘高");
    expect(review).toHaveTextContent("底 8 乘高 3");
    expect(review).toHaveTextContent("底 × 高 ÷ 2");
    expect(apiApplyNoteProposal).not.toHaveBeenCalled();
  });

  it("manually applies a reloaded ready proposal when the target note is active", async () => {
    apiGetNoteProposal.mockResolvedValue(proposal("ready"));
    apiApplyNoteProposal.mockResolvedValue({
      status: "applied",
      proposalId: proposalRef.proposalId,
      requestId: "c05cf879-8e0f-46bc-a2d2-f62f82352d47",
      revision: "R2",
      commit: "commit-2",
      beforeCommit: null,
      changeCount: 2,
      existing: false,
    });
    const provider = activeProvider();
    render(
      <NoteProposalCard
        proposal={proposalRef}
        scope={scope}
        autoApply={false}
        activeNoteProvider={provider}
      />,
    );

    const applyButton = await screen.findByTestId("note-proposal-apply");
    expect(apiApplyNoteProposal).not.toHaveBeenCalled();
    fireEvent.click(applyButton);
    await waitFor(() => {
      expect(screen.getByTestId("note-proposal-card")).toHaveAttribute("data-status", "applied");
    });
    expect(apiApplyNoteProposal).toHaveBeenCalledTimes(1);
    expect(provider.refreshFromServer).toHaveBeenCalledTimes(1);
  });

  it("settles without applying when the target note is no longer active", async () => {
    apiGetNoteProposal.mockResolvedValue(proposal("ready"));
    const onSettled = vi.fn();
    render(
      <NoteProposalCard
        proposal={proposalRef}
        scope={scope}
        autoApply
        activeNoteProvider={null}
        onAutoApplySettled={onSettled}
      />,
    );

    await waitFor(() => {
      expect(onSettled).toHaveBeenCalledWith(proposalRef.proposalId);
    });
    expect(apiApplyNoteProposal).not.toHaveBeenCalled();
  });

  it("does not apply when the manual draft cannot be saved", async () => {
    apiGetNoteProposal.mockResolvedValue(proposal("ready"));
    const provider = activeProvider({ flush: vi.fn(async () => false) });
    const onSettled = vi.fn();
    render(
      <NoteProposalCard
        proposal={proposalRef}
        scope={scope}
        autoApply
        activeNoteProvider={provider}
        onAutoApplySettled={onSettled}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("note-proposal-card")).toHaveAttribute("data-status", "error");
    });
    expect(apiApplyNoteProposal).not.toHaveBeenCalled();
    expect(onSettled).toHaveBeenCalledWith(proposalRef.proposalId);
  });

  it("stops at needs_review without refreshing the note", async () => {
    apiGetNoteProposal.mockResolvedValue(proposal("ready"));
    apiApplyNoteProposal.mockResolvedValue({
      status: "needs_review",
      proposalId: proposalRef.proposalId,
      currentRevision: "R1",
      previewToken: "sha256:preview",
      conflicts: [conflict],
    });
    const provider = activeProvider();
    render(
      <NoteProposalCard
        proposal={proposalRef}
        scope={scope}
        autoApply
        activeNoteProvider={provider}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("note-proposal-card")).toHaveAttribute("data-status", "needs_review");
    });
    expect(apiApplyNoteProposal).toHaveBeenCalledTimes(1);
    expect(provider.refreshFromServer).not.toHaveBeenCalled();
    expect(screen.getByTestId("note-proposal-conflicts")).toHaveTextContent("底 8 乘高 3");
  });

  it("submits explicit conflict choices and refreshes the note", async () => {
    apiGetNoteProposal.mockResolvedValue(conflictProposal());
    apiApplyNoteProposal.mockResolvedValue({
      status: "applied",
      proposalId: proposalRef.proposalId,
      requestId: "c05cf879-8e0f-46bc-a2d2-f62f82352d47",
      revision: "R2",
      commit: "commit-2",
      beforeCommit: null,
      changeCount: 2,
      existing: false,
    });
    const provider = activeProvider();
    render(
      <NoteProposalCard
        proposal={proposalRef}
        scope={scope}
        activeNoteProvider={provider}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("note-proposal-conflicts")).toBeInTheDocument();
    });
    const conflictNode = screen.getByTestId("note-proposal-conflict");
    expect(within(conflictNode).getByTestId("note-proposal-choice-keep_current")).toBeChecked();
    fireEvent.click(within(conflictNode).getByTestId("note-proposal-choice-take_proposal"));
    fireEvent.click(screen.getByTestId("note-proposal-confirm"));

    await waitFor(() => {
      expect(screen.getByTestId("note-proposal-card")).toHaveAttribute("data-status", "applied");
    });
    expect(apiApplyNoteProposal).toHaveBeenCalledTimes(1);
    expect(apiApplyNoteProposal).toHaveBeenCalledWith(
      scope,
      proposalRef.proposalId,
      expect.objectContaining({
        noteUid: "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced",
        baseRevision: "R1",
        previewToken: "sha256:preview",
        resolutions: { "conflict-1": { choice: "take_proposal" } },
      }),
    );
    expect(provider.refreshFromServer).toHaveBeenCalled();
  });

  it("submits manual merge content for a conflict", async () => {
    apiGetNoteProposal.mockResolvedValue(conflictProposal());
    apiApplyNoteProposal.mockResolvedValue({
      status: "applied",
      proposalId: proposalRef.proposalId,
      requestId: "c05cf879-8e0f-46bc-a2d2-f62f82352d47",
      revision: "R2",
      commit: "commit-2",
      beforeCommit: null,
      changeCount: 2,
      existing: false,
    });
    const provider = activeProvider();
    render(
      <NoteProposalCard
        proposal={proposalRef}
        scope={scope}
        activeNoteProvider={provider}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("note-proposal-conflicts")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId("note-proposal-choice-manual"));
    const manual = screen.getByTestId("note-proposal-manual-conflict-1");
    expect(manual).toHaveValue("底 8 乘高 3");
    fireEvent.change(manual, { target: { value: "合并后的结果" } });
    fireEvent.click(screen.getByTestId("note-proposal-confirm"));

    await waitFor(() => {
      expect(screen.getByTestId("note-proposal-card")).toHaveAttribute("data-status", "applied");
    });
    expect(apiApplyNoteProposal).toHaveBeenCalledWith(
      scope,
      proposalRef.proposalId,
      expect.objectContaining({
        previewToken: "sha256:preview",
        resolutions: {
          "conflict-1": { choice: "manual", markdown: "合并后的结果" },
        },
      }),
    );
  });

  it("requires a recompare when the note changed during review", async () => {
    const conflict2 = {
      ...conflict,
      id: "conflict-2",
      current: "最新内容",
      proposed: "最新 AI 建议",
    };
    apiGetNoteProposal.mockResolvedValue(conflictProposal());
    apiApplyNoteProposal.mockResolvedValueOnce({
      status: "needs_review",
      proposalId: proposalRef.proposalId,
      currentRevision: "R2",
      previewToken: "sha256:preview-2",
      conflicts: [conflict2],
    });
    const provider = activeProvider({
      getTarget: () => ({
        kind: "existing",
        nodeId: "area-notes",
        noteUid: "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced",
        revision: "R2",
        source: "page",
        intent: "append",
        readOnly: false,
      }),
    });
    render(
      <NoteProposalCard
        proposal={proposalRef}
        scope={scope}
        activeNoteProvider={provider}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("note-proposal-conflicts")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId("note-proposal-confirm"));
    await waitFor(() => {
      expect(screen.getByText("笔记在这次对比后又有修改，请重新比较后再确认。")).toBeInTheDocument();
    });
    expect(apiApplyNoteProposal).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("note-proposal-recompare"));
    await waitFor(() => {
      expect(screen.getByText("已按最新笔记重新比较，请重新确认剩余差异。")).toBeInTheDocument();
    });
    expect(screen.getByText("最新内容")).toBeInTheDocument();
    expect(apiApplyNoteProposal).toHaveBeenCalledTimes(1);
    const request = (apiApplyNoteProposal.mock.calls[0]?.[2] ?? {}) as Record<string, unknown>;
    expect(request.baseRevision).toBe("R2");
    expect(request).not.toHaveProperty("previewToken");
    expect(request).not.toHaveProperty("resolutions");
  });

  it("defers and resumes conflict review without losing the card", async () => {
    apiGetNoteProposal.mockResolvedValue(conflictProposal());
    renderCard();

    await waitFor(() => {
      expect(screen.getByTestId("note-proposal-conflicts")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId("note-proposal-defer"));
    expect(screen.queryByTestId("note-proposal-conflicts")).not.toBeInTheDocument();
    expect(screen.getByTestId("note-proposal-review-deferred")).toHaveTextContent("已稍后处理。");

    fireEvent.click(screen.getByTestId("note-proposal-resume-review"));
    await waitFor(() => {
      expect(screen.getByTestId("note-proposal-conflicts")).toBeInTheDocument();
    });
  });

  it("dismisses a conflict proposal through the dismiss endpoint", async () => {
    apiGetNoteProposal.mockResolvedValue(conflictProposal());
    apiDismissNoteProposal.mockResolvedValue(proposal("dismissed"));
    renderCard();

    await waitFor(() => {
      expect(screen.getByTestId("note-proposal-conflicts")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId("note-proposal-dismiss"));
    await waitFor(() => {
      expect(screen.getByTestId("note-proposal-card")).toHaveAttribute("data-status", "dismissed");
    });
    expect(apiDismissNoteProposal).toHaveBeenCalledWith(scope, proposalRef.proposalId);
    expect(screen.queryByTestId("note-proposal-conflicts")).not.toBeInTheDocument();
    expect(apiApplyNoteProposal).not.toHaveBeenCalled();
  });

  it("creates a note from a ready creation proposal and refreshes the map", async () => {
    const createRef: ChatNoteProposalRef = { ...proposalRef, kind: "create", changeCount: 1 };
    apiGetNoteProposal.mockResolvedValue(createProposal());
    apiApplyNoteProposal.mockResolvedValue({
      status: "applied",
      proposalId: proposalRef.proposalId,
      requestId: "c05cf879-8e0f-46bc-a2d2-f62f82352d47",
      revision: "R2",
      commit: "commit-new",
      beforeCommit: null,
      changeCount: 1,
      existing: false,
      nodeId: "new-note",
      noteUid: "8f5f60bb-8c63-46f2-a0a7-b4290dd3a639",
    });
    const onMapUpdate = vi.fn();
    const onOpenNote = vi.fn();
    const onLocateNode = vi.fn();
    render(
      <NoteProposalCard
        proposal={createRef}
        scope={scope}
        onMapUpdate={onMapUpdate}
        onOpenNote={onOpenNote}
        onLocateNode={onLocateNode}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("note-proposal-create-target")).toHaveTextContent(
        "在《数学》下新建《新建笔记》",
      );
    });
    fireEvent.click(screen.getByTestId("note-proposal-create-apply"));
    await waitFor(() => {
      expect(screen.getByTestId("note-proposal-card")).toHaveAttribute("data-status", "applied");
    });
    const request = (apiApplyNoteProposal.mock.calls[0]?.[2] ?? {}) as Record<string, unknown>;
    expect(request.requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    expect(request).not.toHaveProperty("noteUid");
    expect(request).not.toHaveProperty("baseRevision");
    expect(onMapUpdate).toHaveBeenCalledWith(["new-note"]);
    fireEvent.click(screen.getByTestId("note-proposal-open-created"));
    expect(onOpenNote).toHaveBeenCalledWith(
      "new-note",
      "新建笔记",
      "8f5f60bb-8c63-46f2-a0a7-b4290dd3a639",
      scope,
    );
    fireEvent.click(screen.getByTestId("note-proposal-locate-created"));
    expect(onLocateNode).toHaveBeenCalledWith("new-note");
  });

  it("dismisses a reloaded ready proposal", async () => {
    apiGetNoteProposal.mockResolvedValue(proposal("ready"));
    apiDismissNoteProposal.mockResolvedValue(proposal("dismissed"));
    renderCard();

    await waitFor(() => {
      expect(screen.getByTestId("note-proposal-card")).toHaveAttribute("data-status", "ready");
    });
    fireEvent.click(screen.getByTestId("note-proposal-dismiss"));
    await waitFor(() => {
      expect(screen.getByTestId("note-proposal-card")).toHaveAttribute("data-status", "dismissed");
    });
    expect(apiDismissNoteProposal).toHaveBeenCalledWith(scope, proposalRef.proposalId);
  });

  it("allows dismissing a blocked proposal without applying it", async () => {
    apiGetNoteProposal.mockResolvedValue(proposal("blocked"));
    apiDismissNoteProposal.mockResolvedValue(proposal("dismissed"));
    renderCard();

    await waitFor(() => {
      expect(screen.getByTestId("note-proposal-card")).toHaveAttribute("data-status", "blocked");
    });
    fireEvent.click(screen.getByTestId("note-proposal-dismiss"));
    await waitFor(() => {
      expect(screen.getByTestId("note-proposal-card")).toHaveAttribute("data-status", "dismissed");
    });
    expect(apiApplyNoteProposal).not.toHaveBeenCalled();
  });

  it("opens the updated note directly after a change proposal is applied", async () => {
    const onOpenNote = vi.fn();
    const applied: NoteProposal = {
      ...proposal("applied"),
      resultRevision: "R2",
      resultCommit: "commit-2",
    };
    apiGetNoteProposal.mockResolvedValue(applied);
    render(
      <NoteProposalCard
        proposal={proposalRef}
        scope={scope}
        onOpenNote={onOpenNote}
      />,
    );

    fireEvent.click(await screen.findByTestId("note-proposal-open-note"));

    expect(onOpenNote).toHaveBeenCalledWith(
      "area-notes",
      "area-notes",
      "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced",
      applied.target,
    );
  });
});
