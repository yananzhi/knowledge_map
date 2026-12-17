/**
 * M12 TC-M12-5..14 + TC-M12-14（footer 回归迁移自 SessionStatsBar.test.tsx）：
 * 双 pill 渲染 / 互斥 / Esc·外部点击关闭 / 无时长降级 / 空数据门控 /
 * format 函数 / 移动端 sheet / cacheWrite==0 隐藏 / footer 原三用例。
 * i18n 走 vitest-setup 全局初始化的 zh-CN 真翻译（含 {{var}} 插值）。
 */
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import i18n from "../../i18n/index.js";
import { DeviceContext } from "../../contexts/DeviceContext.js";
import { StatsPills } from "./StatsPills.js";
import { TurnStatsFooter } from "./TurnStatsFooter.js";
import type { SessionCacheView } from "../../services/api/cache-stats.js";

// 与生产一致：直接传 i18next 真 t（含插值）。
const t = i18n.t.bind(i18n);

const MOCK_VIEW = {
  session_id: "s_1",
  totals: {
    requests: 12, cacheRead: 90, cacheWrite: 10, uncachedInput: 60,
    input: 150, output: 40, cache_rows: 12, uncached_rows: 1, parse_errors: 0,
    wall_ms: 20000,
  },
  hitRate: 0.6,
  agents: [],
  turns: [
    { turn: 1, turn_trace_id: "t_1", requests: 8, cacheRead: 60, input: 100, hitRate: 0.6, prefix_hash: "h1", prefix_hit: null, duration_ms: 12000, output: 25 },
    { turn: 2, turn_trace_id: "t_2", requests: 4, cacheRead: 30, input: 50, hitRate: 0.6, prefix_hash: "h2", prefix_hit: true, duration_ms: 8000, output: 15 },
  ],
} as SessionCacheView;

function renderPills(view: SessionCacheView | null, device: "desktop" | "mobile" = "desktop") {
  return render(
    React.createElement(
      DeviceContext.Provider,
      { value: device },
      React.createElement(StatsPills, { view, t }),
    ),
  );
}

describe("M12 TC-M12-5：两 pill 渲染", () => {
  it("stats-pills 存在；TimePill 含轮数步数速度；UsagePill 含紧凑总量与命中率；svg 14；· 有 aria-hidden", () => {
    const { container } = renderPills(MOCK_VIEW);
    expect(screen.getByTestId("stats-pills")).toBeInTheDocument();
    const time = screen.getByTestId("stats-pill-time");
    expect(time.textContent).toContain("2轮");
    expect(time.textContent).toContain("12步");
    expect(time.textContent).toContain("2 tokens/s"); // 40 输出 / 20s
    const usage = screen.getByTestId("stats-pill-usage");
    expect(usage.textContent).toContain("190"); // 150 + 40 → 紧凑 "190"
    expect(usage.textContent).toContain("60%");
    const svgs = container.querySelectorAll("svg");
    expect(svgs.length).toBe(2);
    for (const s of Array.from(svgs)) {
      expect(s.getAttribute("width")).toBe("14");
      expect(s.getAttribute("height")).toBe("14");
    }
    const dots = container.querySelectorAll('[aria-hidden="true"]');
    expect(dots.length).toBeGreaterThan(0);
  });
});

describe("M12 TC-M12-6：互斥", () => {
  it("点 TimePill 再点 UsagePill ⇒ dialog 始终只有一个，且标题为用量弹窗", () => {
    renderPills(MOCK_VIEW);
    fireEvent.click(screen.getByTestId("stats-pill-time"));
    expect(screen.getAllByTestId("stats-dialog")).toHaveLength(1);
    expect(screen.getByTestId("stats-dialog").getAttribute("aria-label")).toContain("时间与速度");
    fireEvent.click(screen.getByTestId("stats-pill-usage"));
    expect(screen.getAllByTestId("stats-dialog")).toHaveLength(1);
    expect(screen.getByTestId("stats-dialog").getAttribute("aria-label")).toContain("用量明细");
  });

  it("再点同一 pill ⇒ dialog 关闭（toggle）", () => {
    renderPills(MOCK_VIEW);
    const usage = screen.getByTestId("stats-pill-usage");
    fireEvent.click(usage);
    expect(screen.getAllByTestId("stats-dialog")).toHaveLength(1);
    fireEvent.click(usage);
    expect(screen.queryByTestId("stats-dialog")).toBeNull();
  });
});

describe("M12 TC-M12-7：Esc / 外部点击关闭", () => {
  it("Escape 关闭 dialog", () => {
    renderPills(MOCK_VIEW);
    fireEvent.click(screen.getByTestId("stats-pill-usage"));
    expect(screen.getByTestId("stats-dialog")).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("stats-dialog")).toBeNull();
  });

  it("外部 mousedown / touchstart 关闭 dialog", () => {
    renderPills(MOCK_VIEW);
    fireEvent.click(screen.getByTestId("stats-pill-time"));
    expect(screen.getByTestId("stats-dialog")).toBeInTheDocument();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByTestId("stats-dialog")).toBeNull();
    fireEvent.click(screen.getByTestId("stats-pill-time"));
    expect(screen.getByTestId("stats-dialog")).toBeInTheDocument();
    fireEvent.touchStart(document.body);
    expect(screen.queryByTestId("stats-dialog")).toBeNull();
  });
});

describe("M12 TC-M12-8：无 wall_ms 降级", () => {
  it("wall_ms=null ⇒ stats-pill-time 是 SPAN（不可点），点击无 dialog", () => {
    renderPills({ ...MOCK_VIEW, totals: { ...MOCK_VIEW.totals, wall_ms: null } });
    const time = screen.getByTestId("stats-pill-time");
    expect(time.tagName).toBe("SPAN");
    expect(screen.queryByRole("button", { name: /轮/ })).toBeNull();
    fireEvent.click(time);
    expect(screen.queryByTestId("stats-dialog")).toBeNull();
  });
});

describe("M12 TC-M12-9：view null / hitRate null 不渲染", () => {
  it("两条：container.firstChild === null", () => {
    const r1 = renderPills(null);
    expect(r1.container.firstChild).toBeNull();
    r1.unmount();
    const r2 = renderPills({ ...MOCK_VIEW, hitRate: null });
    expect(r2.container.firstChild).toBeNull();
    r2.unmount();
  });
});

describe("M12 TC-M12-15：桌面弹窗水平锚定 pill 正上方（非视口居中）", () => {
  it("dialog 的 left/bottom 由 pill rect 派生：left=rect中心（视口内夹取），bottom=rect上方+8", () => {
    const rect = {
      left: 800, top: 600, width: 100, height: 20,
      right: 900, bottom: 620, x: 800, y: 600,
      toJSON: () => ({}),
    } as unknown as DOMRect;
    const spy = vi
      .spyOn(HTMLButtonElement.prototype, "getBoundingClientRect")
      .mockReturnValue(rect);
    try {
      renderPills(MOCK_VIEW);
      fireEvent.click(screen.getByTestId("stats-pill-usage"));
      const dialog = screen.getByTestId("stats-dialog");
      // 中心 800+50=850（视口 1024 内无需夹取）；bottom=768-600+8=176
      expect(dialog.style.left).toBe("850px");
      expect(dialog.style.bottom).toBe("176px");
    } finally {
      spy.mockRestore();
    }
  });

  it("超宽视口右边缘：left 被夹取不溢出", () => {
    const rect = {
      left: 990, top: 600, width: 30, height: 20,
      right: 1020, bottom: 620, x: 990, y: 600,
      toJSON: () => ({}),
    } as unknown as DOMRect;
    const spy = vi
      .spyOn(HTMLButtonElement.prototype, "getBoundingClientRect")
      .mockReturnValue(rect);
    try {
      renderPills(MOCK_VIEW);
      fireEvent.click(screen.getByTestId("stats-pill-usage"));
      const dialog = screen.getByTestId("stats-dialog");
      // 中心 990+15=1005 → 夹取到 1024-160-8=856
      expect(dialog.style.left).toBe("856px");
    } finally {
      spy.mockRestore();
    }
  });
});

describe("M12 TC-M12-12：移动端底部 sheet", () => {
  it("deviceType mobile ⇒ dialog 含拖拽条且 role=dialog", () => {
    renderPills(MOCK_VIEW, "mobile");
    fireEvent.click(screen.getByTestId("stats-pill-usage"));
    const dialog = screen.getByTestId("stats-dialog");
    expect(dialog.getAttribute("role")).toBe("dialog");
    expect(screen.getByTestId("stats-dialog-handle")).toBeInTheDocument();
  });
});

describe("M12 TC-M12-13：cacheWrite==0 不渲染写入行", () => {
  it("cacheWrite>0 含写入行；==0 不含", () => {
    renderPills(MOCK_VIEW);
    fireEvent.click(screen.getByTestId("stats-pill-usage"));
    expect(screen.getByTestId("stats-dialog").textContent).toContain("缓存写入");
    renderPills({ ...MOCK_VIEW, totals: { ...MOCK_VIEW.totals, cacheWrite: 0 } });
    const usages = screen.getAllByTestId("stats-pill-usage");
    fireEvent.click(usages[usages.length - 1]);
    const dialogs = screen.getAllByTestId("stats-dialog");
    const last = dialogs[dialogs.length - 1];
    expect(last.textContent).not.toContain("缓存写入");
    expect(last.textContent).toContain("缓存命中");
  });
});

describe("M12 TC-M12-14：footer 回归（自 SessionStatsBar.test.tsx 原样迁移）", () => {
  it("footer 显示末轮三数（取 turns[] 末轮）", () => {
    const turns = MOCK_VIEW.turns;
    const last = turns[turns.length - 1];
    render(React.createElement(TurnStatsFooter, { turn: last, t }));
    const footer = screen.getByTestId("turn-stats-footer");
    expect(footer.textContent).toContain("50");
    expect(footer.textContent).toContain("60%");
  });

  it("turn rate null → footer 显示 —", () => {
    render(React.createElement(TurnStatsFooter,
      { turn: { ...MOCK_VIEW.turns[0], hitRate: null }, t }));
    expect(screen.getByTestId("turn-stats-footer").textContent).toContain("—");
  });

  it("turn=null → footer 不渲染", () => {
    const { container } = render(React.createElement(TurnStatsFooter, { turn: null, t }));
    expect(container.firstChild).toBeNull();
  });
});
