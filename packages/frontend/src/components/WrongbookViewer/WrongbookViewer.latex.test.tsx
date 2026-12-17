import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, waitFor, fireEvent } from "@testing-library/react";
import { WrongbookViewer } from "./WrongbookViewer.js";

// Mock api module
const mockGetWrongbook = vi.fn();
vi.mock("../../services/api/index.js", () => ({
  apiGetWrongbook: (...args: unknown[]) => mockGetWrongbook(...args),
}));

describe("WrongbookViewer LaTeX rendering", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renders LaTeX in question_text / analysis / options as KaTeX, not raw $...$", async () => {
    const mockData = {
      _version: 1,
      parent_node_id: "math-knowledge",
      entries: [
        {
          entry_id: "e1",
          concept_category: "几何",
          concept: "勾股定理",
          wrong_records: [
            {
              exam_node_id: "quiz-1",
              question_ref: "Q4",
              user_answer: "1",
              correct_answer: "$\\sqrt{13}$",
              analysis: "单级斜边=$\\sqrt{0.3^2+0.2^2}$=$\\sqrt{0.13}$=$\\sqrt{13}/10$，10级共$\\sqrt{13}$米。",
              wrong_at: new Date().toISOString(),
              question_text: "Q4. 住宅楼梯共 $10$ 级，每级踏面宽 $0.30$ 米、踢面高 $0.20$ 米。若沿每级斜边铺一条LED灯带，求灯带总长（保留根号）。",
              options: ["A. $\\sqrt{13}$ 米", "B. $10$ 米"],
            },
          ],
          wrong_count: 1,
          first_wrong_at: new Date().toISOString(),
          last_wrong_at: new Date().toISOString(),
          last_reviewed_at: null,
          status: "active" as const,
          source_exam_nodes: ["quiz-1"],
          correct_count: 0,
        },
      ],
    };
    mockGetWrongbook.mockResolvedValue(mockData);

    const { container } = render(<WrongbookViewer nodeId="wb-1" />);

    // Wait for data loaded
    await waitFor(() => {
      expect(container.textContent).toContain("勾股定理");
    });

    // Initially collapsed — expand entry (find clickable header with cursor:pointer)
    const entryHeaders = Array.from(container.querySelectorAll("div")).filter((el) =>
      el.textContent?.includes("勾股定理"),
    );
    const clickableHeader = entryHeaders.find((el) => el.textContent?.includes("勾股定理"));
    // Direct click on the header div (onToggle)
    // Find element with style cursor:pointer containing concept
    const headers = container.querySelectorAll("div");
    let target: HTMLElement | null = null;
    for (const h of headers) {
      if (h.textContent?.includes("勾股定理") && (h as HTMLElement).style.cursor === "pointer") {
        target = h as HTMLElement;
        break;
      }
    }
    // Fallback: use the first found
    if (!target) target = clickableHeader as HTMLElement;
    expect(target).not.toBeNull();
    fireEvent.click(target!);

    // After expand, question_text etc should be visible
    await waitFor(() => {
      expect(container.textContent).toContain("住宅楼梯");
    });

    // The raw LaTeX delimiters "$10$" should NOT appear as literal text after rendering
    // If bug exists, they will still be in textContent
    const text = container.textContent ?? "";
    const hasRawDollar = text.includes("$10$") || text.includes("$0.30$") || text.includes("$\\sqrt{13}$");
    // Bug present: raw dollar delimiters visible
    // Fixed: they are replaced by KaTeX rendering, so raw strings disappear
    // This assertion will FAIL before fix, PASS after fix
    expect(hasRawDollar).toBe(false);

    // KaTeX should have rendered at least one math element
    const katexEls = container.querySelectorAll(".katex");
    expect(katexEls.length).toBeGreaterThan(0);
  });

  it("renders plain text without LaTeX still correctly (no KaTeX needed)", async () => {
    const mockData = {
      _version: 1,
      parent_node_id: "math-knowledge",
      entries: [
        {
          entry_id: "e2",
          concept_category: "大数的认识",
          concept: "分级",
          wrong_records: [
            {
              exam_node_id: "quiz-1",
              question_ref: "Q5",
              user_answer: "B",
              correct_answer: "A",
              analysis: "30400000分级后是3040|0000，读作三千零四十万。",
              wrong_at: new Date().toISOString(),
              question_text: "Q5. 30400000 读作（ ）",
              options: ["A. 三千零四十万", "B. 三千四十万"],
            },
          ],
          wrong_count: 1,
          first_wrong_at: new Date().toISOString(),
          last_wrong_at: new Date().toISOString(),
          last_reviewed_at: null,
          status: "active" as const,
          source_exam_nodes: ["quiz-1"],
          correct_count: 0,
        },
      ],
    };
    mockGetWrongbook.mockResolvedValue(mockData);
    const { container } = render(<WrongbookViewer nodeId="wb-2" />);
    await waitFor(() => expect(container.textContent).toContain("分级"));
    const headers = container.querySelectorAll("div");
    let target: HTMLElement | null = null;
    for (const h of headers) {
      if (h.textContent?.includes("分级") && (h as HTMLElement).style.cursor === "pointer") {
        target = h as HTMLElement;
        break;
      }
    }
    expect(target).not.toBeNull();
    fireEvent.click(target!);
    await waitFor(() => expect(container.textContent).toContain("30400000"));
    // Plain text should be present, no raw $ to hide
    expect(container.textContent).toContain("三千零四十万");
    // May have 0 katex, that's ok, but must not crash
    expect(container.textContent).not.toContain("$");
  });

  it("renders display math $$...$$ and multiple inline maths in analysis", async () => {
    const mockData = {
      _version: 1,
      parent_node_id: "math-knowledge",
      entries: [
        {
          entry_id: "e3",
          concept_category: "代数",
          concept: "二次方程",
          wrong_records: [
            {
              exam_node_id: "quiz-1",
              question_ref: "Q1",
              user_answer: "x=1",
              correct_answer: "$x=2$",
              analysis: "由 $$x^2-3x+2=0$$ 得 $(x-1)(x-2)=0$，所以 $x=1$ 或 $x=2$。",
              wrong_at: new Date().toISOString(),
              question_text: "Q1. 解方程 $$x^2-3x+2=0$$",
              options: [],
            },
          ],
          wrong_count: 1,
          first_wrong_at: new Date().toISOString(),
          last_wrong_at: new Date().toISOString(),
          last_reviewed_at: null,
          status: "active" as const,
          source_exam_nodes: ["quiz-1"],
          correct_count: 0,
        },
      ],
    };
    mockGetWrongbook.mockResolvedValue(mockData);
    const { container } = render(<WrongbookViewer nodeId="wb-3" />);
    await waitFor(() => expect(container.textContent).toContain("二次方程"));
    const headers = container.querySelectorAll("div");
    let target: HTMLElement | null = null;
    for (const h of headers) {
      if (h.textContent?.includes("二次方程") && (h as HTMLElement).style.cursor === "pointer") {
        target = h as HTMLElement;
        break;
      }
    }
    fireEvent.click(target!);
    await waitFor(() => expect(container.textContent).toContain("解方程"));
    const katexEls = container.querySelectorAll(".katex");
    // Should have multiple maths: display + inline
    expect(katexEls.length).toBeGreaterThan(1);
    expect(container.textContent).not.toContain("$$");
    expect(container.textContent).not.toContain("$x^2");
  });
});
