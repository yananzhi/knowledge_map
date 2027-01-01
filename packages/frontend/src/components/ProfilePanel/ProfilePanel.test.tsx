import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import { ProfilePanel } from "./ProfilePanel.js";
import { apiPatchStudent } from "../../services/api/index.js";
import { confirmMapSwitch, getCurrentMapId, setCurrentMapId } from "../../services/map-scope.js";
import { AppDialogHost } from "../AppDialog/index.js";
import type { UserProfile } from "@knowledge-world/shared";

let nextProfile: Partial<UserProfile> | null = null;
let nextError: unknown = null;
let nextPending = false;
let resolvePromise: ((p: Partial<UserProfile>) => void) | null = null;

vi.mock("../../services/api/index.js", () => ({
  apiPatchStudent: vi.fn(),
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

describe("ProfilePanel 画像编辑草稿", () => {
  it("切换侧面板后仍在编辑，保留四个字段；明确取消才放弃草稿", async () => {
    nextProfile = makeProfile();
    const onDirtyChange = vi.fn();
    const props = { onClose: vi.fn(), onDirtyChange };
    const { rerender } = render(<ProfilePanel {...props} open />);
    fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    fireEvent.change(screen.getByLabelText(/学段/), { target: { value: "high" } });
    fireEvent.change(screen.getByLabelText("年级"), { target: { value: "高一" } });
    fireEvent.change(screen.getByLabelText(/偏好难度/), { target: { value: "hard" } });
    fireEvent.change(screen.getByLabelText(/自我描述/), { target: { value: "想提高几何成绩" } });

    rerender(<ProfilePanel {...props} open={false} />);
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    expect(screen.queryByRole("button", { name: "保存" })).not.toBeInTheDocument();
    rerender(<ProfilePanel {...props} open />);
    await screen.findByText("学生信息");
    expect(screen.queryByRole("button", { name: "编辑" })).not.toBeInTheDocument();
    expect(screen.getByLabelText(/学段/)).toHaveValue("high");
    expect(screen.getByLabelText("年级")).toHaveValue("高一");
    expect(screen.getByLabelText(/偏好难度/)).toHaveValue("hard");
    expect(screen.getByLabelText(/自我描述/)).toHaveValue("想提高几何成绩");

    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
    expect(screen.getByLabelText("年级")).toHaveValue("初二");
    expect(screen.getByLabelText(/自我描述/)).toHaveValue("");
    expect(apiPatchStudent).not.toHaveBeenCalled();
  });

  it("空学科画像保存失败后切走，重新打开仍能重试保存原输入", async () => {
    nextProfile = { ...makeProfile(), subjects: [] };
    vi.mocked(apiPatchStudent)
      .mockRejectedValueOnce(new Error("离线"))
      .mockResolvedValueOnce({ subjects: [], student: { ...nextProfile.student!, self_description: "喜欢代数" } });
    const onDirtyChange = vi.fn();
    const props = { onClose: vi.fn(), onDirtyChange };
    const { rerender } = render(<ProfilePanel {...props} open />);
    fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
    fireEvent.change(screen.getByLabelText(/自我描述/), { target: { value: "喜欢代数" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(await screen.findByText(/保存失败.*离线/)).toBeInTheDocument();

    rerender(<ProfilePanel {...props} open={false} />);
    rerender(<ProfilePanel {...props} open />);
    await screen.findByText("学生信息");
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    expect(screen.getByText(/保存失败.*离线/)).toBeInTheDocument();
    expect(screen.getByLabelText(/自我描述/)).toHaveValue("喜欢代数");
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await screen.findByRole("button", { name: "编辑" });
    expect(screen.getByText("喜欢代数")).toBeInTheDocument();
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    expect(apiPatchStudent).toHaveBeenLastCalledWith("default", expect.objectContaining({ self_description: "喜欢代数" }));
    expect(screen.queryByText(/保存失败/)).not.toBeInTheDocument();
  });

  it("保存中切回来仍显示已提交内容，返回结果前暂时禁止编辑", async () => {
    const profile = makeProfile();
    nextProfile = profile;
    let finishSave: () => void;
    const response = new Promise<Partial<UserProfile>>((resolve) => {
      finishSave = () => resolve({ ...profile, student: { ...profile.student!, grade: "初三" } });
    });
    vi.mocked(apiPatchStudent).mockReturnValueOnce(response);
    const { rerender } = renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
    fireEvent.change(screen.getByLabelText("年级"), { target: { value: "初三" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    rerender(<ProfilePanel open={false} onClose={() => {}} />);
    rerender(<ProfilePanel open onClose={() => {}} />);
    expect(screen.getByLabelText("年级")).toHaveValue("初三");
    expect(screen.getByLabelText("年级")).toBeDisabled();
    finishSave!();
    expect(await screen.findByText(/初三/)).toBeInTheDocument();
  });

  it("未编辑时重新打开会刷新画像", async () => {
    nextProfile = makeProfile();
    const { rerender } = renderPanel();
    expect(await screen.findByText(/初二/)).toBeInTheDocument();
    rerender(<ProfilePanel open={false} onClose={() => {}} />);
    nextProfile = { ...nextProfile, student: { ...nextProfile.student!, grade: "初三" } };
    rerender(<ProfilePanel open onClose={() => {}} />);
    expect(await screen.findByText(/初三/)).toBeInTheDocument();
  });

  it("面板隐藏时切地图仍需确认，取消切换保留草稿，取消编辑后不再拦截", async () => {
    nextProfile = makeProfile();
    render(<AppDialogHost />);
    const { rerender } = renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
    fireEvent.change(screen.getByLabelText("年级"), { target: { value: "初三" } });
    rerender(<ProfilePanel open={false} onClose={() => {}} />);

    let pending!: Promise<boolean>;
    act(() => { pending = confirmMapSwitch(); });
    fireEvent.click(await screen.findByTestId("app-dialog-cancel"));
    expect(await pending).toBe(false);
    rerender(<ProfilePanel open onClose={() => {}} />);
    expect(screen.getByLabelText("年级")).toHaveValue("初三");
    act(() => { pending = confirmMapSwitch(); });
    fireEvent.click(await screen.findByTestId("app-dialog-confirm"));
    expect(await pending).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(await confirmMapSwitch()).toBe(true);
    expect(apiPatchStudent).not.toHaveBeenCalled();
  });

  it.each(["用户", "地图"])("切换%s后不沿用之前的画像草稿", async (scope) => {
    nextProfile = makeProfile();
    const { rerender } = renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
    fireEvent.change(screen.getByLabelText(/自我描述/), { target: { value: "我的草稿" } });
    const originalUrl = window.location.href;
    const originalMap = getCurrentMapId();
    try {
      if (scope === "用户") window.history.replaceState(null, "", "?user=other");
      else setCurrentMapId("map-other");
      nextProfile = makeProfile();
      rerender(<ProfilePanel open onClose={() => {}} />);
      expect(await screen.findByText(/初二/)).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "编辑" }));
      expect(screen.getByLabelText(/自我描述/)).toHaveValue("");
    } finally {
      window.history.replaceState(null, "", originalUrl);
      setCurrentMapId(originalMap);
    }
  });
});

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
