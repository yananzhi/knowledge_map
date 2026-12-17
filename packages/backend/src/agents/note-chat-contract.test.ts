import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ChatMessageSchema, ChatSessionSchema } from "@knowledge-world/shared";
import { extractNoteProposalForSSE, toPersistedToolResult } from "./agent-flow.js";

const proposalId = "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced";
const noteProposal = { proposalId, kind: "change", changeCount: 2 };

describe("note proposal chat contract", () => {
  it("forwards only a small validated noteProposal reference over SSE", () => {
    const forwarded = extractNoteProposalForSSE("propose_note_change", {
      data: {
        noteProposal,
        markdown: "never forwarded to generic SSE data",
        session: { secret: "never forwarded" },
      },
    });
    assert.deepEqual(forwarded, { noteProposal });
    assert.equal(extractNoteProposalForSSE("read_note", { data: { noteProposal } }), undefined);
    assert.equal(extractNoteProposalForSSE("propose_note_change", { data: { noteProposal: { proposalId: "bad" } } }), undefined);
    assert.equal(extractNoteProposalForSSE("propose_note_change", {
      data: { noteProposal: { ...noteProposal, markdown: "extra" } },
    }), undefined);
  });

  it("persists the reference on the card and keeps legacy cards readable", () => {
    const persisted = toPersistedToolResult("call-1", {
      tool_name: "propose_note_change",
      args: { mode: "replace-selection" },
      result: "success",
      display: "已生成修改建议（2 处）",
      data: { noteProposal },
    });
    assert.deepEqual(persisted.noteProposal, noteProposal);
    assert.equal(persisted.status, "success");

    const legacy = toPersistedToolResult("call-2", {
      tool_name: "read_note",
      result: "success",
      display: "已读取笔记",
      data: { markdown: "not persisted" },
    });
    assert.equal(legacy.noteProposal, undefined);

    const message = ChatMessageSchema.parse({
      id: "m-1",
      role: "assistant",
      content: "",
      ts: "2026-12-15T08:00:00.000Z",
      tool_results: [persisted, legacy],
    });
    assert.deepEqual(message.tool_results[0]?.noteProposal, noteProposal);

    const session = ChatSessionSchema.parse({
      id: "s-1",
      created_at: "2026-12-15T08:00:00.000Z",
      messages: [message, { id: "m-old", role: "assistant", content: "old", ts: "2026-12-15T07:00:00.000Z" }],
    });
    assert.equal(session.messages[1]?.tool_results.length, 0);
  });
});
