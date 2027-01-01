import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "@testing-library/jest-dom";
import { makeDesktopLayoutProps } from "./desktopLayoutProps.fixture.js";
import { Layout, LayoutWorkspace } from "./Layout.js";
import { DeviceContext, type DeviceType } from "../../contexts/DeviceContext.js";
import { AppDialogHost, resetAppDialogQueue } from "../AppDialog/index.js";
import { stubGraphGeometry } from "../DependencyGraph/graphGeometry.fixture.js";
import type { Tab } from "../TabBar/TabBar.js";
import { confirmMapSwitch } from "../../services/map-scope.js";

vi.mock("../KnowledgeMap/KnowledgeMap.js", () => ({ KnowledgeMap: () => null }));
vi.mock("../ChatPanel/ChatPanel.js", () => ({ ChatPanel: () => null }));
vi.mock("./SharedOverlays.js", () => ({ SharedOverlays: () => null }));
vi.mock("../SettingsPanel/SettingsPanel.js", () => ({ SettingsPanel: () => null }));
vi.mock("../ProfilePanel/ProfilePanel.js", () => ({ ProfilePanel: () => null }));
vi.mock("../MapSelector/MapSelector.js", () => ({ MapSelector: () => null }));
vi.mock("../../services/config.js", () => ({ getUserId: () => "test-user" }));
vi.mock("../../services/api/index.js", () => ({
  getDefaultBaseUrl: () => "http://localhost",
  apiCheckGitStatus: async () => ({ gitAvailable: true }),
  apiGetMapRevision: async () => 0,
  apiGetViewState: async () => ({ viewState: {} }),
  apiPutViewState: async () => ({ viewState: {} }),
}));
const save = vi.hoisted(() => vi.fn());
vi.mock("../../services/api/dependency-graph.js", () => ({
  apiSaveDependencyGraph: save,
  apiListDependencyGraphFiles: async () => [],
  apiGetDependencyGraphNodeIndex: async () => [],
  apiGetDependencyGraph: async () => ({
    version: 1,
    nodes: [
      { id: "math", name: "代数", type: "concept" },
      { id: "vector", name: "向量", type: "concept" },
    ],
    edges: [{ from: "math", to: "vector", type: "required" }],
  }),
}));

const map: Tab = { id: "map", title: "知识地图" };
const graph: Tab = { id: "dependency-graph", type: "dependency-graph", title: "内置依赖树" };

function layout(mobile: boolean, active: Tab, tabs = [map, graph], mobileView: "pages" | "chat" = "pages") {
  const props = makeDesktopLayoutProps({
    isMobile: mobile,
    tabs,
    activeTab: active,
    activeTabId: active.id,
    mobileView,
    mobileActivePage: active === graph ? graph : null,
    mobileSelectedPageId: active === graph ? graph.id : null,
  });
  return <LayoutWorkspace {...props} />;
}

beforeEach(() => stubGraphGeometry(1200, 800));

afterEach(() => {
  cleanup();
  localStorage.clear();
  save.mockReset();
  resetAppDialogQueue();
});

async function editGraph() {
  fireEvent.click(await screen.findByTestId("dep-node-math"));
  fireEvent.change(screen.getByTestId("dep-edit-name"), { target: { value: "草稿代数" } });
  expect(screen.getByTestId("dep-save")).toBeEnabled();
}

describe.each([false, true])("依赖树草稿（mobile=%s）", (mobile) => {
  it("切走后不响应删除，切回仍能编辑并撤销原修改", async () => {
    const { rerender } = render(layout(mobile, graph));
    await editGraph();

    rerender(layout(mobile, map));
    fireEvent.keyDown(window, { key: "Delete" });
    rerender(layout(mobile, graph));
    expect(await screen.findByTestId("dep-node-math")).toHaveTextContent("草稿代数");
    expect(screen.getByTestId("dep-edit-name")).toHaveValue("草稿代数");
    expect(screen.getByTestId("dep-save")).toBeEnabled();
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(screen.getByTestId("dep-node-math")).toHaveTextContent("代数");
    expect(screen.getByTestId("dep-save")).toBeDisabled();

    rerender(layout(mobile, map, [map]));
    expect(screen.queryByTestId("dep-node-math")).not.toBeInTheDocument();
  });
});

it("手机保留页面选择切到聊天时，退格不删除后台选中的边", async () => {
  const { rerender } = render(layout(true, graph));
  fireEvent.click(await screen.findByTestId("dep-edge-0"));
  rerender(layout(true, graph, [map, graph], "chat"));
  expect(fireEvent.keyDown(window, { key: "Backspace" })).toBe(true);
  rerender(layout(true, graph));
  expect(screen.getByTestId("dep-edge-0")).toBeVisible();
  fireEvent.keyDown(window, { key: "Delete" });
  expect(screen.queryByTestId("dep-edge-0")).toBeNull();
});

function workspace(device: DeviceType) {
  return <DeviceContext.Provider value={device}><Layout onLogout={() => {}} /><AppDialogHost /></DeviceContext.Provider>;
}

function openWorkspace() {
  localStorage.setItem("knowledge-world:ui:test-user:tabs", JSON.stringify([map, graph, { id: "extra", title: "其他页" }]));
  localStorage.setItem("knowledge-world:ui:test-user:activeTabId", JSON.stringify(graph.id));
  return render(workspace("desktop"));
}

it("窗口切到手机布局再切回，保留依赖树草稿和撤销栈", async () => {
  const { rerender } = openWorkspace();
  await editGraph();
  rerender(workspace("mobile"));
  fireEvent.keyDown(window, { key: "Delete" });
  rerender(workspace("desktop"));
  expect(await screen.findByTestId("dep-node-math")).toHaveTextContent("草稿代数");
  expect(screen.getByTestId("dep-edit-name")).toHaveValue("草稿代数");
  fireEvent.keyDown(window, { key: "z", ctrlKey: true });
  expect(screen.getByTestId("dep-save")).toBeDisabled();
  fireEvent.click(screen.getByTestId("dep-node-math"));
  expect(screen.getByTestId("dep-edit-name")).toHaveValue("代数");
});

it("关闭依赖树可取消，保存失败保留，重试成功才关闭", async () => {
  const user = userEvent.setup();
  openWorkspace();
  await editGraph();
  const close = () => fireEvent.click(within(screen.getAllByTestId("tab-item")[1]!).getByText("×"));
  close();
  await user.click(await screen.findByTestId("app-dialog-cancel"));
  expect(screen.getByTestId("dep-edit-name")).toHaveValue("草稿代数");
  expect(save).not.toHaveBeenCalled();

  save.mockRejectedValueOnce(new Error("离线")).mockResolvedValueOnce({ ok: true });
  close();
  fireEvent.click(await screen.findByTestId("app-dialog-confirm"));
  expect(await screen.findByText(/离线/)).toBeVisible();
  expect(screen.getByTestId("dep-edit-name")).toHaveValue("草稿代数");
  close();
  fireEvent.click(await screen.findByTestId("app-dialog-confirm"));
  await waitFor(() => expect(screen.queryByTestId("dep-edit-name")).toBeNull());
  expect(save).toHaveBeenCalledTimes(2);
  expect(screen.getByText("其他页")).toBeVisible();
});

it("关闭全部时，取消保留所有页；明确放弃才关闭后台依赖树", async () => {
  const user = userEvent.setup();
  openWorkspace();
  await editGraph();
  fireEvent.click(screen.getByText(map.title));
  const closeAll = () => {
    fireEvent.contextMenu(screen.getByText(map.title));
    fireEvent.click(screen.getByText("关闭所有标签"));
  };
  closeAll();
  await user.click(await screen.findByTestId("app-dialog-cancel"));
  expect(screen.getAllByTestId("tab-item")).toHaveLength(3);
  closeAll();
  fireEvent.click(await screen.findByTestId("app-dialog-discard"));
  await waitFor(() => expect(screen.getAllByTestId("tab-item")).toHaveLength(1));
  expect(save).not.toHaveBeenCalled();
});

it.each([
  ["其他页", "关闭左侧标签"],
  [map.title, "关闭右侧标签"],
  ["其他页", "关闭其它标签"],
])("从%s执行%s时，取消保留整批标签和修改", async (title, action) => {
  openWorkspace();
  await editGraph();
  fireEvent.contextMenu(screen.getByText(title));
  fireEvent.click(screen.getByText(action));
  fireEvent.click(await screen.findByTestId("app-dialog-cancel"));
  expect(screen.getAllByTestId("tab-item")).toHaveLength(3);
  expect(screen.getByTestId("dep-edit-name")).toHaveValue("草稿代数");
});

it("切换地图会重载页面，后台依赖树也可以取消切换", async () => {
  openWorkspace();
  await editGraph();
  fireEvent.click(screen.getByText(map.title));
  let switching!: Promise<boolean>;
  await act(async () => { switching = confirmMapSwitch(); });
  fireEvent.click(screen.getByTestId("app-dialog-cancel"));
  expect(await switching).toBe(false);
  fireEvent.click(screen.getAllByTestId("tab-item")[1]!);
  expect(screen.getByTestId("dep-edit-name")).toHaveValue("草稿代数");
});

it("关闭其它标签不触及保留的依赖树，不询问也不丢失修改", async () => {
  openWorkspace();
  await editGraph();
  fireEvent.contextMenu(screen.getAllByTestId("tab-item")[1]!);
  fireEvent.click(screen.getByText("关闭其它标签"));
  expect(screen.queryByTestId("app-dialog")).toBeNull();
  expect(screen.getAllByTestId("tab-item")).toHaveLength(2);
  expect(screen.getByTestId("dep-edit-name")).toHaveValue("草稿代数");
});
