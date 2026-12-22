import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeploymentModeContext } from "../../contexts/DeploymentModeContext.js";
import { DeviceContext } from "../../contexts/DeviceContext.js";
import { setCurrentMapId } from "../../services/map-scope.js";
import { MessageContent } from "../ChatPanel/MessageContent.js";
import { useLayoutState } from "./useLayoutState.js";

vi.mock("../../services/api/index.js", async (importOriginal) => {
  const viewState = { version: 1, collapsedNodeIds: [], bySession: {} };
  return {
    ...await importOriginal<typeof import("../../services/api/index.js")>(),
    apiCheckGitStatus: vi.fn().mockResolvedValue({ gitAvailable: false }),
    apiGetMapRevision: vi.fn().mockResolvedValue(0),
    apiGetViewState: vi.fn().mockResolvedValue({ viewState }),
    apiPutViewState: vi.fn().mockResolvedValue({ viewState }),
  };
});

vi.mock("../../services/api/pages.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../services/api/pages.js")>(),
  apiGetPageVersions: vi.fn().mockResolvedValue({}),
}));

const mapId = "map-physics";
const nodeId = "metric-diagonal";
const page = "lesson.html";
const scoped = `/api/users/default/maps/${mapId}/pages/${nodeId}/${page}`;
const savedLink = `/api/pages/${mapId}/${nodeId}/${page}`;

function wrapper({ children }: { children: ReactNode }) {
  return (
    <DeviceContext.Provider value="desktop">
      <DeploymentModeContext.Provider value="server">{children}</DeploymentModeContext.Provider>
    </DeviceContext.Provider>
  );
}

describe("learning page tabs in a non-default map", () => {
  beforeEach(() => {
    localStorage.clear();
    setCurrentMapId(mapId);
  });

  afterEach(() => {
    cleanup();
    setCurrentMapId(null);
    localStorage.clear();
  });

  it.each([
    { action: "opens the scoped page", alreadyOpen: false },
    { action: "focuses the existing page tab", alreadyOpen: true },
  ])("a saved chat link $action", async ({ alreadyOpen }) => {
    const { result } = renderHook(() => useLayoutState({ onLogout: () => {} }), { wrapper });
    if (alreadyOpen) {
      await act(async () => { result.current.openPageTab(scoped, "Metric tensor"); });
    }
    const original = result.current.tabs.find(tab => tab.url === scoped);

    render(<MessageContent
      content={`[Updated page](${savedLink})`}
      streaming={false}
      onOpenPage={(url, title) => { result.current.openPageTab(url, title); }}
      t={key => key}
    />);
    await act(async () => { fireEvent.click(screen.getByRole("link", { name: "Updated page" })); });

    const pages = result.current.tabs.filter(tab => tab.url);
    expect(pages).toHaveLength(1);
    expect(pages[0].url).toBe(scoped);
    expect(result.current.activeTabId).toBe(pages[0].id);
    if (original) expect(pages[0]).toEqual(original);
  });

  it("a node change marks the page in this map but leaves an identical page in another map alone", async () => {
    const { result } = renderHook(() => useLayoutState({ onLogout: () => {} }), { wrapper });
    const other = scoped.replace(mapId, "map-math");
    await act(async () => { result.current.openPageTab(scoped, "Physics"); });
    await act(async () => { result.current.openPageTab(other, "Math"); });

    await act(async () => { result.current.handleMapUpdate([nodeId]); });

    expect(result.current.tabs.find(tab => tab.url === scoped)?.needsRefresh).toBe(true);
    expect(result.current.tabs.find(tab => tab.url === other)?.needsRefresh).toBeFalsy();
  });
});
