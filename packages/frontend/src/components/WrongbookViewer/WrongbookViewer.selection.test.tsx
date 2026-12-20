import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import { WrongbookViewer } from "./WrongbookViewer.js";
import {
  getSelectionAskSnapshot,
  resetSelectionAskStore,
} from "../../services/selection/selection-ask-store.js";

const mocks = vi.hoisted(() => ({
  apiGetWrongbook: vi.fn(),
}));

vi.mock("../../services/api/index.js", () => ({
  apiGetWrongbook: mocks.apiGetWrongbook,
}));

vi.mock("../../services/config.js", () => ({
  getUserId: () => "test-user",
}));

const wrongbook = {
  _version: 1,
  parent_node_id: "root",
  wrongbook_node_id: "wb-1",
  entries: [
    {
      entry_id: "e1",
      concept_category: "力学",
      concept: "大气压强",
      wrong_records: [
        {
          exam_node_id: "exam-1",
          question_ref: "第1题",
          user_answer: "A",
          correct_answer: "B",
          analysis: "大气压强产生的原因是空气受到重力作用",
          wrong_at: "2026-01-01T00:00:00.000Z",
          question_text: "下列关于大气压强的说法正确的是？",
        },
      ],
      wrong_count: 1,
      first_wrong_at: "2026-01-01T00:00:00.000Z",
      last_wrong_at: "2026-01-01T00:00:00.000Z",
      last_reviewed_at: null,
      status: "active" as const,
      source_exam_nodes: ["exam-1"],
      correct_count: 0,
    },
  ],
};

describe("WrongbookViewer selection context", () => {
  beforeEach(() => {
    resetSelectionAskStore();
    mocks.apiGetWrongbook.mockReset().mockResolvedValue(wrongbook);
  });
  afterEach(() => {
    resetSelectionAskStore();
    window.getSelection()?.removeAllRanges();
  });

  it("opens selection menu with wrongbook source and explanation field", async () => {
    render(<WrongbookViewer nodeId="wb-1" />);
    const concept = await screen.findByText("大气压强");
    fireEvent.click(concept);
    const explanation = await screen.findByText(/大气压强产生的原因是空气受到重力作用/);
    const fieldEl = explanation.closest("[data-wrongbook-field]")!;
    expect(fieldEl).toHaveAttribute("data-wrongbook-field", "explanation");

    const range = document.createRange();
    range.selectNodeContents(fieldEl);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);

    fireEvent.contextMenu(fieldEl, { clientX: 120, clientY: 80 });
    await waitFor(() => {
      expect(getSelectionAskSnapshot()).not.toBeNull();
    });
    const snapshot = getSelectionAskSnapshot()!;
    expect(snapshot.mode).toBe("menu");
    expect(snapshot.anchor).toMatchObject({ x: 120, y: 80 });
    expect(snapshot.context.source).toMatchObject({
      type: "wrongbook",
      nodeId: "wb-1",
      entryId: "e1",
      questionIndex: 0,
      questionTitle: "大气压强 · 第1题",
    });
    expect(snapshot.context.location.field).toBe("explanation");
    expect(snapshot.context.location.headingPath).toEqual(["大气压强", "第1题"]);
    expect(snapshot.context.text).toContain("大气压强产生的原因是空气受到重力作用");
  });
});
