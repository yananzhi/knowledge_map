import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import { ProfilePanel } from "./ProfilePanel.js";
import type { UserProfile } from "@knowledge-world/shared";

let nextProfile: Partial<UserProfile> | null = null;
let nextError: unknown = null;
let nextPending = false;
let resolvePromise: ((p: Partial<UserProfile>) => void) | null = null;

vi.mock("../../services/api/index.js", () => ({
  apiGetProfile: vi.fn(() => {
    if (nextPending) {
      return new Promise<Partial<UserProfile>>((res) => {
        resolvePromise = res;
      });
    }
    if (nextError !== null) return Promise.reject(nextError);
    return Promise.resolve(nextProfile);
  }),
}));

vi.mock("../../contexts/DeviceContext.js", () => ({
  useIsMobile: () => false,
}));

beforeEach(() => {
  nextProfile = null;
  nextError = null;
  nextPending = false;
  resolvePromise = null;
  vi.clearAllMocks();
});

function makeProfile(): Partial<UserProfile> {
  return {
    _version: 3,
    student: {
      level: "middle",
      grade: "初二",
      preferred_difficulty: "medium",
      effective_explanations: [],
      struggle_topics: [],
      common_mistakes: [],
    },
    subjects: [
      {
        name: "数学",
        stats: { node_count: 5, learned_count: 0, weak_count: 0, quizzes: 3 },
        mastery_summary: {},
        knowledge_tree: [],
      },
    ],
    reconcile_at: "2026-08-19T00:00:00.000Z",
    updated_at: "2026-08-19T00:00:00.000Z",
  };
}

function makeProfileWithTree(): Partial<UserProfile> {
  const p = makeProfile();
  p.subjects = [
    {
      name: "数学",
      stats: { node_count: 6, learned_count: 1, weak_count: 1, quizzes: 3 },
      mastery_summary: {},
      knowledge_tree: [
        {
          name: "分数",
          mastery: "mastered",
          overridden: false,
          note: null,
          last_assessed_at: null,
          evidence: [],
          override: null,
          source: "map",
          children: [
            {
              name: "通分",
              mastery: "weak",
              overridden: false,
              note: null,
              last_assessed_at: null,
              evidence: [],
              override: null,
              source: "map",
              children: [],
            },
          ],
        },
      ],
    },
  ];
  return p;
}

function renderPanel(open = true) {
  return render(React.createElement(ProfilePanel, { open, onClose: () => {} }));
}

describe("ProfilePanel（V1-V5，dev-with-tdd-review Step 3）", () => {
  it("V1 open 时调用 apiGetProfile(depth=2) 并渲染 student + 学科统计", async () => {
    nextProfile = makeProfile();
    renderPanel();

    const { apiGetProfile } = await import("../../services/api/index.js");
    expect(apiGetProfile).toHaveBeenCalledWith("default", { depth: 2 });

    expect(await screen.findByText(/初二/)).toBeInTheDocument();
    expect(screen.getByText("数学")).toBeInTheDocument();
    expect(screen.getByText(/测验数/)).toBeInTheDocument();
  });

  it("V2 概念树 mastery 徽标（掌握/薄弱）", async () => {
    nextProfile = makeProfileWithTree();
    renderPanel();

    expect((await screen.findAllByText("已掌握")).length).toBeGreaterThan(0);
    expect(screen.getAllByText("薄弱").length).toBeGreaterThan(0);
  });

  it("V3 请求失败 → 错误文案，组件不崩", async () => {
    nextError = new Error("boom");
    renderPanel();

    expect(await screen.findByText("画像加载失败")).toBeInTheDocument();
  });

  it("V4 空 profile（无 subjects）→ 空状态文案", async () => {
    nextProfile = { _version: 3, student: { effective_explanations: [], struggle_topics: [], common_mistakes: [] }, subjects: [] };
    renderPanel();

    expect(await screen.findByText("暂无学习画像")).toBeInTheDocument();
  });

  it("V5 关闭后 resolve 的 in-flight 结果不写入（cancelled 守卫）", async () => {
    nextPending = true;
    const { rerender } = renderPanel();
    expect(screen.getByText("加载中…")).toBeInTheDocument();
    expect(resolvePromise).not.toBeNull();

    rerender(React.createElement(ProfilePanel, { open: false, onClose: () => {} }));
    resolvePromise?.(makeProfile());
    await new Promise((r) => setTimeout(r, 0));

    expect(screen.queryByText(/初二/)).not.toBeInTheDocument();
  });

  it("V5 对照：面板保持打开时 in-flight 结果正常写入", async () => {
    nextPending = true;
    renderPanel();
    expect(screen.getByText("加载中…")).toBeInTheDocument();

    resolvePromise?.(makeProfile());
    expect(await screen.findByText(/初二/)).toBeInTheDocument();
  });

  it("closed 时不发起请求", async () => {
    renderPanel(false);
    const { apiGetProfile } = await import("../../services/api/index.js");
    expect(apiGetProfile).not.toHaveBeenCalled();
  });
});