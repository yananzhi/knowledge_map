import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom";
import { AboutSection } from "./AboutSection.js";

const t = (key: string, opts?: Record<string, unknown>) => {
  if (key === "settings.about") return "关于";
  if (key === "settings.version") return `版本 ${opts?.version ?? ""}`;
  if (key === "settings.commit") return "提交";
  if (key === "settings.commitCopy") return "复制";
  if (key === "settings.buildTime") return `构建于 ${opts?.time ?? ""}`;
  if (key === "settings.versionUnavailable") return "版本不可用";
  if (key === "common.loading") return "加载中";
  return key;
};

const buildInfo = { version: "1.2.3", commit: "abcdef1234567890", buildTime: "2026-07-22T00:00:00Z" };

describe("AboutSection - triple-click debug shortcut", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-22T12:00:00Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("fires onActivate on three rapid clicks", () => {
    const onActivate = vi.fn();
    render(<AboutSection buildInfo={buildInfo} buildInfoError={false} t={t} onActivate={onActivate} />);
    const title = screen.getByText("关于");

    fireEvent.click(title);
    fireEvent.click(title);
    fireEvent.click(title);

    expect(onActivate).toHaveBeenCalledTimes(1);
  });

  it("does not fire on a single click", () => {
    const onActivate = vi.fn();
    render(<AboutSection buildInfo={buildInfo} buildInfoError={false} t={t} onActivate={onActivate} />);
    fireEvent.click(screen.getByText("关于"));
    expect(onActivate).not.toHaveBeenCalled();
  });

  it("does not fire on a double click", () => {
    const onActivate = vi.fn();
    render(<AboutSection buildInfo={buildInfo} buildInfoError={false} t={t} onActivate={onActivate} />);
    const title = screen.getByText("关于");
    fireEvent.click(title);
    fireEvent.click(title);
    expect(onActivate).not.toHaveBeenCalled();
  });

  it("resets when clicks are spaced outside the window", () => {
    const onActivate = vi.fn();
    render(<AboutSection buildInfo={buildInfo} buildInfoError={false} t={t} onActivate={onActivate} />);
    const title = screen.getByText("关于");

    // Two clicks, then advance past the 600ms window, then a third click.
    fireEvent.click(title);
    fireEvent.click(title);
    vi.setSystemTime(new Date("2026-07-22T12:00:01Z")); // +1s, outside window
    fireEvent.click(title);

    expect(onActivate).not.toHaveBeenCalled();
  });

  it("renders the optional hint when provided", () => {
    render(
      <AboutSection
        buildInfo={buildInfo}
        buildInfoError={false}
        t={t}
        onActivate={() => {}}
        hint="DEBUG_TOKEN 未配置"
      />,
    );
    expect(screen.getByText("DEBUG_TOKEN 未配置")).toBeInTheDocument();
  });

  it("does not attach a click handler when onActivate is omitted", () => {
    // Renders without error; clicking the title is a no-op.
    render(<AboutSection buildInfo={buildInfo} buildInfoError={false} t={t} />);
    fireEvent.click(screen.getByText("关于"));
    // No assertion needed beyond not throwing; the title has no onClick.
    expect(screen.getByText("关于")).toBeInTheDocument();
  });
});
