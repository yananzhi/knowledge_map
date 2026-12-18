import { describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";
import "@testing-library/jest-dom";
import { MobileLayout } from "./MobileLayout.js";
import { makeDesktopLayoutProps } from "./desktopLayoutProps.fixture.js";
import type { Tab } from "../TabBar/TabBar.js";

vi.mock("../KnowledgeMap/KnowledgeMap.js", () => ({ KnowledgeMap: () => <div /> }));
vi.mock("../ChatPanel/ChatPanel.js", () => ({ ChatPanel: () => <div /> }));
vi.mock("./SharedOverlays.js", () => ({ SharedOverlays: () => <div /> }));
vi.mock("../TabBar/TabBar.js", () => ({ TabBar: () => <div /> }));
vi.mock("../MapSelector/MapSelector.js", () => ({ MapSelector: () => <div /> }));
vi.mock("../PageViewer/PageViewer.js", () => ({ PageViewer: () => <div /> }));
vi.mock("../MobileHeader/MobileHeader.js", () => ({ MobileHeader: () => <div /> }));
vi.mock("../MobileBottomNav/MobileBottomNav.js", () => ({
  MobileBottomNav: () => <div />,
  MoreActionSheet: () => <div />,
}));
vi.mock("../WrongbookViewer/WrongbookViewer.js", () => ({ WrongbookViewer: () => <div /> }));
vi.mock("../DependencyGraph/DependencyGraphEditor.js", () => ({ DependencyGraphEditor: () => <div /> }));
vi.mock("../NoteViewer/NoteViewer.js", () => ({
  NoteViewer: (props: { tabId?: string; active?: boolean }) => (
    <div
      data-testid={`note-mock-${props.tabId}`}
      data-active={String(props.active === true)}
    />
  ),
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

function renderMobile(overrides: Parameters<typeof makeDesktopLayoutProps>[0]) {
  return render(<MobileLayout {...makeDesktopLayoutProps({ tabs: TABS, ...overrides })} />);
}

function note(container: HTMLElement, tabId: string): HTMLElement | null {
  return container.querySelector(`[data-testid="note-mock-${tabId}"]`) as HTMLElement | null;
}

describe("MobileLayout: note tab keep-alive", () => {
  it("keeps note A alive when switching to note B, hides it, and passes active", () => {
    const { container, rerender } = renderMobile({
      mobileView: "pages",
      mobileSelectedPageId: "note-a",
      mobileActivePage: NOTE_A,
      activeTab: NOTE_A,
    });
    const noteA = note(container, "note-a");
    expect(noteA).not.toBeNull();
    expect(noteA).toHaveAttribute("data-active", "true");
    expect(container.querySelectorAll('[data-testid="note-mock-note-a"]')).toHaveLength(1);
    expect(note(container, "note-b")).toBeNull();

    rerender(
      <MobileLayout
        {...makeDesktopLayoutProps({
          tabs: TABS,
          mobileView: "pages",
          mobileSelectedPageId: "note-b",
          mobileActivePage: NOTE_B,
          activeTab: NOTE_B,
        })}
      />,
    );
    expect(note(container, "note-a")).toBe(noteA);
    expect(note(container, "note-a")).toHaveAttribute("data-active", "false");
    const wrapperA = note(container, "note-a")!.closest("[data-note-tab='note-a']") as HTMLElement;
    expect(wrapperA).toHaveStyle({ visibility: "hidden", pointerEvents: "none" });
    expect(note(container, "note-b")).toHaveAttribute("data-active", "true");
    expect(note(container, "note-b")!.closest("[data-note-tab='note-b']")).toHaveStyle({
      visibility: "visible",
    });
    expect(container.querySelectorAll('[data-testid="note-mock-note-b"]')).toHaveLength(1);
  });

  it("keeps notes mounted but inactive in chat view, and reactivates when back on the note page", () => {
    const { container, rerender } = renderMobile({
      mobileView: "pages",
      mobileSelectedPageId: "note-a",
      mobileActivePage: NOTE_A,
      activeTab: NOTE_A,
    });
    const noteA = note(container, "note-a");

    rerender(
      <MobileLayout
        {...makeDesktopLayoutProps({
          tabs: TABS,
          mobileView: "chat",
          mobileSelectedPageId: "note-a",
          mobileActivePage: NOTE_A,
          activeTab: NOTE_A,
        })}
      />,
    );
    expect(note(container, "note-a")).toBe(noteA);
    expect(note(container, "note-a")).toHaveAttribute("data-active", "false");
    const wrapperA = note(container, "note-a")!.closest("[data-note-tab='note-a']") as HTMLElement;
    expect(wrapperA).toHaveStyle({ visibility: "hidden" });

    rerender(
      <MobileLayout
        {...makeDesktopLayoutProps({
          tabs: TABS,
          mobileView: "pages",
          mobileSelectedPageId: "note-a",
          mobileActivePage: NOTE_A,
          activeTab: NOTE_A,
        })}
      />,
    );
    expect(note(container, "note-a")).toBe(noteA);
    expect(note(container, "note-a")).toHaveAttribute("data-active", "true");
    expect(wrapperA).toHaveStyle({ visibility: "visible" });
  });

  it("hides all visited note tabs and marks them inactive on the tab grid", () => {
    const { container, rerender } = renderMobile({
      mobileView: "pages",
      mobileSelectedPageId: "note-a",
      mobileActivePage: NOTE_A,
      activeTab: NOTE_A,
    });
    const noteA = note(container, "note-a");
    rerender(
      <MobileLayout
        {...makeDesktopLayoutProps({
          tabs: TABS,
          mobileView: "pages",
          mobileSelectedPageId: "note-b",
          mobileActivePage: NOTE_B,
          activeTab: NOTE_B,
        })}
      />,
    );
    expect(note(container, "note-b")).not.toBeNull();

    rerender(
      <MobileLayout
        {...makeDesktopLayoutProps({
          tabs: TABS,
          mobileView: "pages",
          mobileSelectedPageId: null,
          mobileActivePage: null,
          activeTab: undefined,
        })}
      />,
    );
    expect(note(container, "note-a")).toBe(noteA);
    expect(note(container, "note-a")).toHaveAttribute("data-active", "false");
    expect(note(container, "note-b")).toHaveAttribute("data-active", "false");
    expect(container.querySelectorAll("[data-note-tab]")).toHaveLength(2);
    expect(note(container, "note-a")!.closest("[data-note-tab='note-a']")).toHaveStyle({ visibility: "hidden" });
    expect(note(container, "note-b")!.closest("[data-note-tab='note-b']")).toHaveStyle({ visibility: "hidden" });
  });
});
