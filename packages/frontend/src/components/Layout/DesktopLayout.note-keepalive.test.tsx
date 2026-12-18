import { beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import { DesktopLayout } from "./DesktopLayout.js";
import { makeDesktopLayoutProps } from "./desktopLayoutProps.fixture.js";
import type { Tab } from "../TabBar/TabBar.js";

const viewerMounts = vi.hoisted(() => ({ counts: {} as Record<string, number> }));

vi.mock("../KnowledgeMap/KnowledgeMap.js", () => ({ KnowledgeMap: () => <div /> }));
vi.mock("../ChatPanel/ChatPanel.js", () => ({ ChatPanel: () => <div /> }));
vi.mock("./SharedOverlays.js", () => ({ SharedOverlays: () => <div /> }));
vi.mock("../LeftSidebar/LeftSidebar.js", () => ({ LeftSidebar: () => <div /> }));
vi.mock("../TabBar/TabBar.js", () => ({ TabBar: () => <div /> }));
vi.mock("../MapSelector/MapSelector.js", () => ({ MapSelector: () => <div /> }));
vi.mock("../PageViewer/PageViewer.js", () => ({ PageViewer: () => <div /> }));
vi.mock("../WrongbookViewer/WrongbookViewer.js", () => ({ WrongbookViewer: () => <div /> }));
vi.mock("../DependencyGraph/DependencyGraphEditor.js", () => ({ DependencyGraphEditor: () => <div /> }));
vi.mock("../NoteViewer/NoteViewer.js", () => ({
  NoteViewer: (props: { tabId?: string; nodeId: string; active?: boolean }) => {
    const mountKey = props.tabId ?? props.nodeId;
    React.useEffect(() => {
      viewerMounts.counts[mountKey] = (viewerMounts.counts[mountKey] ?? 0) + 1;
    }, [mountKey]);
    return (
      <div
        data-testid={`note-mock-${mountKey}`}
        data-active={String(props.active === true)}
      />
    );
  },
}));

const scope = { userId: "u1", mapId: "m1" };

const NOTE_A: Tab = {
  id: "note-a",
  title: "笔记 A",
  type: "note",
  noteScope: scope,
  noteNodeId: "node-a",
  noteUid: "uid-a",
};
const NOTE_B: Tab = {
  id: "note-b",
  title: "笔记 B",
  type: "note",
  noteScope: scope,
  noteNodeId: "node-b",
  noteUid: "uid-b",
};
const TABS: Tab[] = [{ id: "map", title: "知识地图" }, NOTE_A, NOTE_B];

function renderWithActive(activeTabId: string, tabs: Tab[] = TABS) {
  const activeTab = tabs.find((tab) => tab.id === activeTabId);
  return render(
    <DesktopLayout {...makeDesktopLayoutProps({ tabs, activeTabId, activeTab })} />,
  );
}

function rerenderWithActive(
  rerender: ReturnType<typeof render>["rerender"],
  activeTabId: string,
  tabs: Tab[] = TABS,
) {
  const activeTab = tabs.find((tab) => tab.id === activeTabId);
  rerender(<DesktopLayout {...makeDesktopLayoutProps({ tabs, activeTabId, activeTab })} />);
}

beforeEach(() => {
  viewerMounts.counts = {};
});

describe("DesktopLayout: note tab keep-alive", () => {
  it("keeps note viewers mounted across tab switches, hides inactive ones, and passes active", () => {
    const { container, rerender } = renderWithActive("map");
    expect(container.querySelector('[data-testid="note-mock-note-a"]')).toBeNull();

    rerenderWithActive(rerender, "note-a");
    const noteA = screen_query(container, "note-a");
    expect(noteA).toHaveAttribute("data-active", "true");
    expect(noteA.closest("[data-note-tab='note-a']")).toHaveStyle({
      visibility: "visible",
    });
    expect(container.querySelectorAll('[data-testid="note-mock-note-a"]')).toHaveLength(1);

    rerenderWithActive(rerender, "note-b");
    const hiddenA = screen_query(container, "note-a");
    expect(hiddenA).toBe(noteA);
    expect(hiddenA).toHaveAttribute("data-active", "false");
    const wrapperA = hiddenA.closest("[data-note-tab='note-a']") as HTMLElement;
    expect(wrapperA).toHaveStyle({ visibility: "hidden", pointerEvents: "none" });
    expect(wrapperA.style.display).not.toBe("none");
    const noteB = screen_query(container, "note-b");
    expect(noteB).toHaveAttribute("data-active", "true");

    rerenderWithActive(rerender, "note-a");
    const backA = screen_query(container, "note-a");
    expect(backA).toBe(noteA);
    expect(backA).toHaveAttribute("data-active", "true");
    expect(backA.closest("[data-note-tab='note-a']")).toHaveStyle({ visibility: "visible" });
    expect(viewerMounts.counts["note-a"]).toBe(1);
    expect(viewerMounts.counts["note-b"]).toBe(1);
    expect(container.querySelectorAll('[data-testid="note-mock-note-b"]')).toHaveLength(1);
  });

  it("unmounts a note viewer when its tab is closed", () => {
    const { container, rerender } = renderWithActive("note-a");
    expect(screen_query(container, "note-a")).not.toBeNull();

    const remaining = TABS.filter((tab) => tab.id !== "note-a");
    rerenderWithActive(rerender, "note-b", remaining);
    expect(container.querySelector('[data-testid="note-mock-note-a"]')).toBeNull();
    expect(container.querySelector("[data-note-tab='note-a']")).toBeNull();
    expect(screen_query(container, "note-b")).not.toBeNull();
  });
});

function screen_query(container: HTMLElement, tabId: string): HTMLElement {
  const element = container.querySelector(`[data-testid="note-mock-${tabId}"]`) as HTMLElement | null;
  expect(element).not.toBeNull();
  return element!;
}
