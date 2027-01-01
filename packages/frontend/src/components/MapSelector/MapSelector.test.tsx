import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom";
import type { MapSummary } from "@knowledge-world/shared";

const apiListMaps = vi.fn();
const apiCreateMap = vi.fn();
const apiRenameMap = vi.fn();
const apiArchiveMap = vi.fn();
const apiRestoreMap = vi.fn();
const apiRetryMapMigration = vi.fn();
const apiPreviewLegacyImport = vi.fn();
const apiImportLegacyMap = vi.fn();

vi.mock("../../services/api/maps.js", () => ({
  apiListMaps: (...args: unknown[]) => apiListMaps(...args),
  apiCreateMap: (...args: unknown[]) => apiCreateMap(...args),
  apiRenameMap: (...args: unknown[]) => apiRenameMap(...args),
  apiArchiveMap: (...args: unknown[]) => apiArchiveMap(...args),
  apiRestoreMap: (...args: unknown[]) => apiRestoreMap(...args),
  apiRetryMapMigration: (...args: unknown[]) => apiRetryMapMigration(...args),
  apiPreviewLegacyImport: (...args: unknown[]) => apiPreviewLegacyImport(...args),
  apiImportLegacyMap: (...args: unknown[]) => apiImportLegacyMap(...args),
}));

const { MapProvider } = await import("../../contexts/MapContext.js");
const { MapSelector } = await import("./MapSelector.js");
const { AppDialogHost } = await import("../AppDialog/index.js");

function summary(id: string, name: string, extra: Partial<MapSummary> = {}): MapSummary {
  return {
    id,
    name,
    root_label: name,
    status: "active",
    legacy: false,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    archived_at: null,
    is_compat: false,
    ...extra,
  };
}

const catalog = {
  layout: "v1" as const,
  maps: [summary("map-a", "数学", { is_compat: true, legacy: true }), summary("map-b", "函数专题")],
  compat_map_id: "map-a",
  migration: null,
};

describe("MapSelector / MapProvider", () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.clearAllMocks();
    apiListMaps.mockResolvedValue(catalog);
  });

  it("装载清单后显示地图下拉，默认选中兼容图", async () => {
    render(
      <MapProvider>
        <MapSelector />
      </MapProvider>,
    );

    const select = await screen.findByTestId("map-selector-select");
    expect(select).toHaveValue("map-a");
    const options = Array.from(select.querySelectorAll("option")).map((o) => o.textContent);
    expect(options).toEqual(["数学", "函数专题"]);
  });

  it("旧布局不显示选择器", async () => {
    apiListMaps.mockResolvedValue({ layout: "v0", maps: [], compat_map_id: null, migration: null });
    render(
      <MapProvider>
        <MapSelector />
      </MapProvider>,
    );
    await waitFor(() => expect(apiListMaps).toHaveBeenCalled());
    expect(screen.queryByTestId("map-selector-select")).toBeNull();
  });

  it("管理面板可改名并刷新清单", async () => {
    const promptSpy = vi.spyOn(window, "prompt");
    apiRenameMap.mockResolvedValue({ map: summary("map-a", "新数学") });

    render(
      <MapProvider>
        <AppDialogHost />
        <MapSelector />
      </MapProvider>,
    );

    fireEvent.click(await screen.findByTestId("map-manage"));
    const manager = await screen.findByTestId("map-manager");
    const renameButtons = Array.from(manager.querySelectorAll("button")).filter(
      (b) => b.textContent === "改名",
    );
    expect(renameButtons).toHaveLength(2);
    fireEvent.click(renameButtons[0]!);

    const input = await screen.findByTestId("app-dialog-input");
    expect(input).toHaveValue("数学");
    fireEvent.change(input, { target: { value: "新数学" } });
    fireEvent.click(screen.getByTestId("app-dialog-confirm"));

    await waitFor(() => expect(apiRenameMap).toHaveBeenCalledWith("default", "map-a", "新数学"));
    await waitFor(() => expect(apiListMaps).toHaveBeenCalledTimes(2));
    expect(promptSpy).not.toHaveBeenCalled();
    promptSpy.mockRestore();
  });

  it("旧布局视图键一次性搬到兼容图键", async () => {
    window.localStorage.setItem("knowledge-world:map:default:selectedNodeId", JSON.stringify("n-old"));
    window.localStorage.setItem("knowledge-world:ui:default:tabs", JSON.stringify([{ id: "map", title: "图" }]));

    render(
      <MapProvider>
        <MapSelector />
      </MapProvider>,
    );

    await screen.findByTestId("map-selector-select");
    expect(window.localStorage.getItem("knowledge-world:map:map-a:selectedNodeId")).toBe(
      JSON.stringify("n-old"),
    );
    expect(window.localStorage.getItem("knowledge-world:ui:map-a:tabs")).not.toBeNull();
  });

  it("管理面板接入已有数据目录：预览确认后导入并刷新清单", async () => {
    const promptSpy = vi.spyOn(window, "prompt");
    const confirmSpy = vi.spyOn(window, "confirm");
    const legacyDir = "D:/old-pc/default";
    apiPreviewLegacyImport.mockResolvedValue({
      source_dir: "D:/old-pc/default",
      candidates: [],
      requires_selection: false,
      map_name: "旧数学",
      root_label: "旧数学",
      business_version: 15,
      node_count: 3,
      page_count: 2,
      html_count: 2,
      session_count: 1,
      task_count: 0,
      has_git: false,
      skipped_shared_entries: ["config.json"],
      unknown_entries: [],
    });
    apiImportLegacyMap.mockResolvedValue({
      map: summary("map-old", "旧数学"),
      operation_id: "op-1",
      node_count: 3,
      source_dir: "D:/old-pc/default",
    });

    render(
      <MapProvider>
        <AppDialogHost />
        <MapSelector />
      </MapProvider>,
    );

    fireEvent.click(await screen.findByTestId("map-manage"));
    fireEvent.click(await screen.findByTestId("map-manager-import"));

    const pathInput = await screen.findByTestId("app-dialog-input");
    fireEvent.change(pathInput, { target: { value: legacyDir } });
    fireEvent.click(screen.getByTestId("app-dialog-confirm"));

    await waitFor(() =>
      expect(apiPreviewLegacyImport).toHaveBeenCalledWith("default", legacyDir),
    );
    const confirmMessage = await screen.findByTestId("app-dialog-message");
    expect(confirmMessage).toHaveTextContent("接入为一张新地图");
    fireEvent.click(screen.getByTestId("app-dialog-confirm"));

    await waitFor(() =>
      expect(apiImportLegacyMap).toHaveBeenCalledWith("default", legacyDir),
    );
    await waitFor(() => expect(apiListMaps).toHaveBeenCalledTimes(2));
    expect(promptSpy).not.toHaveBeenCalled();
    expect(confirmSpy).not.toHaveBeenCalled();
    promptSpy.mockRestore();
    confirmSpy.mockRestore();
  });

  it("URL ?map= 优先于本地记录", async () => {
    window.localStorage.setItem("knowledge-world:map:default:current", "map-a");
    window.history.pushState({}, "", "/?map=map-b");
    try {
      render(
        <MapProvider>
          <MapSelector />
        </MapProvider>,
      );
      const select = await screen.findByTestId("map-selector-select");
      expect(select).toHaveValue("map-b");
    } finally {
      window.history.pushState({}, "", "/");
    }
  });

  it("书签指向已归档地图：显示恢复入口而不是下拉", async () => {
    apiListMaps.mockResolvedValue({
      ...catalog,
      maps: [
        summary("map-a", "数学", { is_compat: true, legacy: true }),
        summary("map-b", "函数专题", { status: "archived", archived_at: "2026-02-01T00:00:00.000Z" }),
      ],
    });
    window.history.pushState({}, "", "/?map=map-b");
    try {
      render(
        <MapProvider>
          <MapSelector />
        </MapProvider>,
      );
      const blocked = await screen.findByTestId("map-blocked");
      expect(blocked.textContent).toContain("已归档");
      expect(screen.queryByTestId("map-selector-select")).toBeNull();
    } finally {
      window.history.pushState({}, "", "/");
    }
  });
});
