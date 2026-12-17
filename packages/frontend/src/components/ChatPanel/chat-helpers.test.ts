import { describe, it, expect } from "vitest";
import { toLocalMessage, messageBatchIds, parseNoteProposalRef } from "./chat-helpers.js";

describe("toLocalMessage tool_results", () => {
  it("preserves persisted tool_results from the server snapshot", () => {
    const local = toLocalMessage({
      id: "m_1",
      role: "assistant",
      content: "好了",
      ts: "2026-01-01T00:00:00.000Z",
      status: "complete",
      tool_results: [
        {
          call_id: "c1",
          tool_name: "create_node",
          display: "已创建",
          link: "/api/pages/u/math/math.html",
          status: "success",
        },
      ],
    } as never);
    expect(local.tool_results).toHaveLength(1);
    expect(local.tool_results![0].link).toBe("/api/pages/u/math/math.html");
  });

  it("legacy message without tool_results does not crash", () => {
    const local = toLocalMessage({
      id: "m_2",
      role: "assistant",
      content: "旧回复",
      ts: "2026-01-01T00:00:00.000Z",
      status: "complete",
    } as never);
    expect(local.tool_results).toBeUndefined();
    expect(local.content).toBe("旧回复");
  });

  it("explicit empty tool_results maps to undefined (no cards)", () => {
    const local = toLocalMessage({
      id: "m_3",
      role: "assistant",
      content: "纯文本",
      ts: "2026-01-01T00:00:00.000Z",
      status: "complete",
      tool_results: [],
    } as never);
    expect(local.tool_results).toBeUndefined();
  });

  it("keeps rejected records (persist layer stores them; render layer filters)", () => {
    const local = toLocalMessage({
      id: "m_4",
      role: "assistant",
      content: "部分被拒绝",
      ts: "2026-01-01T00:00:00.000Z",
      status: "complete",
      tool_results: [
        {
          call_id: "c9",
          tool_name: "edit_html",
          display: "操作被拒绝",
          status: "rejected",
          rejection_reason: "needs_review",
        },
      ],
    } as never);
    expect(local.tool_results).toHaveLength(1);
    expect(local.tool_results![0].status).toBe("rejected");
    expect(local.tool_results![0].rejection_reason).toBe("needs_review");
  });

  it("B方案：toLocalMessage 透传 batch_id（会话落盘即关联真相）", () => {
    const local = toLocalMessage({
      id: "m_5",
      role: "assistant",
      content: "已在后台生成",
      ts: "2026-01-01T00:00:00.000Z",
      status: "complete",
      tool_results: [
        {
          call_id: "c-batch",
          tool_name: "start_batch",
          display: "后台批量任务已启动",
          status: "success",
          batch_id: "batch-abc123",
        },
      ],
    } as never);
    expect(local.tool_results).toHaveLength(1);
    expect(local.tool_results![0].batch_id).toBe("batch-abc123");
  });
});

describe("messageBatchIds（B方案：消息↔后台任务关联）", () => {
  it("提取 start_batch 成功卡片的 batch_id", () => {
    expect(messageBatchIds({
      role: "assistant",
      content: "x",
      tool_results: [
        { call_id: "c1", tool_name: "start_batch", display: "已启动", status: "success", batch_id: "batch-a" },
        { call_id: "c2", tool_name: "create_node", display: "已建", status: "success" },
      ],
    })).toEqual(["batch-a"]);
  });

  it("无卡片/无 batch 卡片 → 空数组（不崩）", () => {
    expect(messageBatchIds({ role: "assistant", content: "x" })).toEqual([]);
    expect(messageBatchIds({ role: "user", content: "hi" })).toEqual([]);
    expect(messageBatchIds({
      role: "assistant",
      content: "x",
      tool_results: [{ call_id: "c1", tool_name: "start_batch", display: "转圈中", status: "loading" }],
    })).toEqual([]);
  });

  it("一条消息多个 batch → 全返回（保持 SSE 到达序）", () => {
    expect(messageBatchIds({
      role: "assistant",
      content: "x",
      tool_results: [
        { call_id: "c1", tool_name: "start_batch", display: "a", status: "success", batch_id: "batch-a" },
        { call_id: "c2", tool_name: "start_batch", display: "b", status: "success", batch_id: "batch-b" },
      ],
    })).toEqual(["batch-a", "batch-b"]);
  });
});

describe("note proposal references", () => {
  const proposalRef = {
    proposalId: "a86e1d8b-6464-48d6-8b56-b00f74aa7d18",
    kind: "change" as const,
    changeCount: 2,
  };

  it("preserves a persisted noteProposal reference on reload", () => {
    const local = toLocalMessage({
      id: "m_note",
      role: "assistant",
      content: "已生成建议",
      ts: "2026-01-01T00:00:00.000Z",
      status: "complete",
      tool_results: [
        {
          call_id: "c-note",
          tool_name: "propose_note_change",
          display: "已生成修改建议",
          status: "success",
          noteProposal: proposalRef,
        },
      ],
    } as never);
    expect(local.tool_results?.[0]?.noteProposal).toEqual(proposalRef);
  });

  it("parses only valid proposal references from the two proposal tools", () => {
    expect(parseNoteProposalRef("propose_note_change", { noteProposal: proposalRef })).toEqual(proposalRef);
    const created = { ...proposalRef, kind: "create" as const };
    expect(parseNoteProposalRef("propose_note_create", { noteProposal: created })).toEqual(created);

    expect(parseNoteProposalRef("read_note", { noteProposal: proposalRef })).toBeUndefined();
    expect(parseNoteProposalRef("propose_note_change", { noteProposal: { ...proposalRef, changeCount: -1 } })).toBeUndefined();
    expect(parseNoteProposalRef("propose_note_change", { noteProposal: { ...proposalRef, markdown: "private" } })).toBeUndefined();
    expect(parseNoteProposalRef("propose_note_change", {})).toBeUndefined();
  });
});
