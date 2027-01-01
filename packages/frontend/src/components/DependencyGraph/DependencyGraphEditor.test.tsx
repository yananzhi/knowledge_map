/**
 * DependencyGraphEditor.test.tsx — 编辑器级测试（上传 / Ctrl+C/V / Del / 撤销 / 打开面板）。
 *
 * 用 `setDefaultTransport` 注入假 transport，而不是 `vi.stubGlobal("fetch")`：
 * `defaultTransport()` 会缓存 HttpTransport 实例（含 fetchFn），跨用例再改 global
 * fetch 不会被已缓存实例看到——曾导致"上传失败"用例请求根本没发出。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act, fireEvent, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import { DependencyGraphEditor } from "./DependencyGraphEditor.js";
import { stubGraphGeometry } from "./graphGeometry.fixture.js";
import { AppDialogHost, resetAppDialogQueue } from "../AppDialog/index.js";
import { setDefaultTransport } from "../../services/api/transport.js";
import type { Transport } from "../../services/transport.js";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    // 带插值：把 opts 以 "key|k=v" 附在末尾，便于测试断言传入参数
    t: (k: string, opts?: Record<string, unknown>) =>
      opts
        ? `${k}|${Object.entries(opts).map(([key, val]) => `${key}=${String(val)}`).join(",")}`
        : k,
    i18n: { language: "zh-CN" },
  }),
}));

const SEED = {
  version: 1,
  nodes: [{ id: "a", name: "节点A", type: "concept" }],
  edges: [],
};

/** 最近一次上传请求体（供上传用例断言），每次 installTransport 重置。 */
let lastUpload: { filename?: unknown; content?: unknown } | null = null;

/** 安装假 transport；`uploadFails` 时 upload 抛后端中文错误。 */
function installTransport(opts: { uploadFails?: boolean; savePending?: Promise<void> } = {}) {
  lastUpload = null;
  const transport = {
    request: vi.fn(async (channel: string, params: Record<string, unknown>) => {
      if (channel === "dependency-graph:upload") {
        lastUpload = { filename: params.filename, content: params.content };
        if (opts.uploadFails) throw new Error("Request failed: 400 存在循环依赖（a → b → a）");
        // 模拟后端重名静默改名：原名 graph.yaml 已存在 → 加学科前缀
        return { ok: true, path: "mathematics-graph.yaml", commit_hash: null };
      }
      if (channel === "dependency-graph:getFile") {
        return {
          version: 1,
          nodes: [{ id: "uploaded.node", name: "上传的节点", type: "concept" }],
          edges: [],
        };
      }
      if (channel === "dependency-graph:roots") {
        return {
          roots: [
            { id: "data", label: "内置依赖树", path: "D:/w/data/default/dependency-graph" },
            { id: "project", label: "项目根", path: "D:/w" },
          ],
        };
      }
      if (channel === "dependency-graph:browse") {
        return {
          dirs: [],
          files: ["graph.yaml", "other.yaml"],
          dir: "",
          root: { id: "data", label: "内置依赖树", path: "D:/w/data/default/dependency-graph" },
        };
      }
      if (channel === "dependency-graph:list") return { files: ["graph.yaml"] };
      if (channel === "dependency-graph:save" || channel === "dependency-graph:saveFile") {
        await opts.savePending;
        return { ok: true, commit_hash: null };
      }
      return SEED;
    }),
  } as unknown as Transport;
  setDefaultTransport(transport);
  return transport;
}

beforeEach(() => stubGraphGeometry(1200, 800));

function keyDown(key: string, ctrlKey: boolean) {
  act(() => {
    window.dispatchEvent(new window.KeyboardEvent("keydown", { key, ctrlKey, bubbles: true }));
  });
}

function keyPress(key: string) {
  act(() => {
    window.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true }));
  });
}

function posKey(): string | undefined {
  const keys: string[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k?.startsWith("knowledge-world:depGraph:")) keys.push(k);
  }
  return keys[0];
}

describe("DependencyGraphEditor 打开面板", () => {
  beforeEach(() => {
    localStorage.clear();
    installTransport();
  });

  it("打开按钮展开目录树，显示绝对路径与可选项", async () => {
    render(<DependencyGraphEditor />);
    await screen.findByTestId("dep-node-a");
    expect(screen.queryByTestId("dep-file-picker")).toBeNull();
    fireEvent.click(screen.getByTestId("dep-open-files"));
    expect(await screen.findByTestId("dep-file-picker")).toBeInTheDocument();
    expect(await screen.findByTestId("dep-root-data")).toBeInTheDocument();
    expect(screen.getByTestId("dep-root-project")).toBeInTheDocument();
    expect(screen.getByTestId("dep-breadcrumb")).toBeInTheDocument();
    expect(screen.getByTestId("dep-picker-abs").textContent).toContain("D:/w/data/default/dependency-graph");
  });
});

describe("DependencyGraphEditor 默认打开的文件（D1 seed 多文件结构）", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  /**
   * D1 的 seed 拷成 `<subject>/<file>.yaml` 多文件结构；`graph.yaml` 只是编辑器早年
   * 的存量文件。默认应打开 **seed 里的文件**，而不是 graph.yaml，
   * 否则用户打开内置依赖树看到的是一棵空/过时的树。
   * 多学科并存时优先物理：字母序首位是 biology，直接用排序首位会让人每次打开都切一次。
   */
  it("有 seed 嵌套文件时，默认打开物理（而非顶层 graph.yaml）", async () => {
    const opened: string[] = [];
    const transport = {
      request: vi.fn(async (channel: string, params?: Record<string, unknown>) => {
        if (channel === "dependency-graph:list") {
          return { files: ["graph.yaml", "mathematics/mathematics.yaml", "physics/middle-school.yaml"] };
        }
        if (channel === "dependency-graph:getFile") {
          opened.push(String(params?.path ?? ""));
          return SEED;
        }
        if (channel === "dependency-graph:roots") {
          return { roots: [{ id: "data", label: "内置依赖树", path: "D:/w/data/default/dependency-graph" }] };
        }
        return SEED;
      }),
    } as unknown as Transport;
    setDefaultTransport(transport);

    render(<DependencyGraphEditor />);
    await screen.findByTestId("dep-node-a");

    expect(opened[0]).toBe("physics/middle-school.yaml");
  });

  it("seed 里没有物理时，回落到排序后的第一个学科文件", async () => {
    const opened: string[] = [];
    const transport = {
      request: vi.fn(async (channel: string, params?: Record<string, unknown>) => {
        if (channel === "dependency-graph:list") {
          return { files: ["graph.yaml", "mathematics/mathematics.yaml", "biology/biology.yaml"] };
        }
        if (channel === "dependency-graph:getFile") {
          opened.push(String(params?.path ?? ""));
          return SEED;
        }
        if (channel === "dependency-graph:roots") {
          return { roots: [{ id: "data", label: "内置依赖树", path: "D:/w/data/default/dependency-graph" }] };
        }
        return SEED;
      }),
    } as unknown as Transport;
    setDefaultTransport(transport);

    render(<DependencyGraphEditor />);
    await screen.findByTestId("dep-node-a");

    expect(opened[0]).toBe("biology/biology.yaml");
  });

  it("没有 seed 文件时，回落到顶层 graph.yaml（向后兼容）", async () => {
    let defaultCalled = false;
    const transport = {
      request: vi.fn(async (channel: string) => {
        if (channel === "dependency-graph:list") return { files: ["graph.yaml"] };
        if (channel === "dependency-graph:get") { defaultCalled = true; return SEED; }
        if (channel === "dependency-graph:roots") {
          return { roots: [{ id: "data", label: "内置依赖树", path: "D:/w/data/default/dependency-graph" }] };
        }
        return SEED;
      }),
    } as unknown as Transport;
    setDefaultTransport(transport);

    render(<DependencyGraphEditor />);
    await screen.findByTestId("dep-node-a");
    expect(defaultCalled).toBe(true);
  });
});

describe("DependencyGraphEditor 节点搜索（居中 + 闪两下）", () => {
  beforeEach(() => {
    localStorage.clear();
    // 多节点图：便于搜索
    const transport = {
      request: vi.fn(async (channel: string) => {
        if (channel === "dependency-graph:list") return { files: ["graph.yaml"] };
        if (channel === "dependency-graph:roots") {
          return { roots: [{ id: "data", label: "内置依赖树", path: "D:/w/data/default/dependency-graph" }] };
        }
        if (channel === "dependency-graph:get") {
          return {
            version: 1,
            nodes: [
              { id: "math.add", name: "加法", type: "concept" },
              { id: "math.mul", name: "乘法", type: "concept" },
              { id: "math.div", name: "除法", type: "skill" },
            ],
            edges: [],
          };
        }
        return SEED;
      }),
    } as unknown as Transport;
    setDefaultTransport(transport);
  });

  it("输入关键词列出匹配节点（名字/id 都匹配）", async () => {
    render(<DependencyGraphEditor />);
    await screen.findByTestId("dep-node-math.add");

    fireEvent.change(screen.getByTestId("dep-search-input"), { target: { value: "法" } });
    const results = await screen.findAllByTestId("dep-search-result");
    expect(results.length).toBe(3); // 加法/乘法/除法

    fireEvent.change(screen.getByTestId("dep-search-input"), { target: { value: "mul" } });
    const byId = await screen.findAllByTestId("dep-search-result");
    expect(byId.length).toBe(1);
    expect(byId[0].getAttribute("data-node-id")).toBe("math.mul");
  });

  it("无匹配时显示空态文案", async () => {
    render(<DependencyGraphEditor />);
    await screen.findByTestId("dep-node-math.add");
    fireEvent.change(screen.getByTestId("dep-search-input"), { target: { value: "zzz不存在" } });
    expect(await screen.findByTestId("dep-search-empty")).toBeInTheDocument();
  });

  it("点选结果 ⇒ 该节点被选中（出现闪烁高亮）", async () => {
    render(<DependencyGraphEditor />);
    await screen.findByTestId("dep-node-math.add");

    fireEvent.change(screen.getByTestId("dep-search-input"), { target: { value: "除法" } });
    const results = await screen.findAllByTestId("dep-search-result");
    fireEvent.click(results[0]);

    // 闪烁高亮的 testid 只挂在被搜索命中的那个节点上 ⇒ 同时证明"选中了正确节点"
    const flash = await screen.findByTestId("dep-node-flash");
    expect(flash.closest("[data-testid='dep-node-math.div']")).not.toBeNull();
  });

  it("点选后该节点闪一下（命中高亮标记出现）", async () => {
    render(<DependencyGraphEditor />);
    await screen.findByTestId("dep-node-math.add");

    fireEvent.change(screen.getByTestId("dep-search-input"), { target: { value: "乘法" } });
    const results = await screen.findAllByTestId("dep-search-result");
    fireEvent.click(results[0]);

    // 闪烁由 dep-node-flash 标记驱动（180ms 一轮亮/暗）
    await vi.waitFor(() => {
      expect(screen.getByTestId("dep-node-flash")).toBeInTheDocument();
    });
  });

  it("回车选中第一项、Esc 关闭下拉", async () => {
    render(<DependencyGraphEditor />);
    await screen.findByTestId("dep-node-math.add");
    const input = screen.getByTestId("dep-search-input");

    fireEvent.change(input, { target: { value: "法" } });
    // 等结果渲染出来再回车（onKeyDown 在 results 为空时直接 return）
    await screen.findAllByTestId("dep-search-result");
    fireEvent.keyDown(input, { key: "Enter" });
    // 选中第一项（加法）：下拉关闭即证明 Enter 生效
    expect(screen.queryByTestId("dep-search-results")).toBeNull();

    // Esc 关掉下拉（用不同关键词，避免 React 对同值 setState 跳过重渲染）
    fireEvent.change(input, { target: { value: "除" } });
    expect(await screen.findByTestId("dep-search-results")).toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByTestId("dep-search-results")).toBeNull();
  });
});

describe("DependencyGraphEditor 上传", () => {
  beforeEach(() => {
    localStorage.clear();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("选文件 → 上传（带文件名与内容）→ 打开被改名后的文件进入编辑", async () => {
    installTransport();
    render(<DependencyGraphEditor />);
    await screen.findByTestId("dep-node-a");

    const yamlText = "version: 1\nnodes:\n  - id: x.y\n    name: X\n    type: concept\nedges: []\n";
    const file = new File([yamlText], "graph.yaml", { type: "text/yaml" });
    fireEvent.change(screen.getByTestId("dep-upload-input"), { target: { files: [file] } });

    // 上传后被改名为 mathematics-graph.yaml，内容进入编辑器
    expect(await screen.findByTestId("dep-node-uploaded.node")).toBeInTheDocument();
    expect(lastUpload?.filename).toBe("graph.yaml");
    expect(String(lastUpload?.content)).toContain("x.y");
  });

  it("上传失败时显示后端错误文案", async () => {
    installTransport({ uploadFails: true });
    render(<DependencyGraphEditor />);
    await screen.findByTestId("dep-node-a");

    const file = new File(["bad"], "bad.yaml", { type: "text/yaml" });
    fireEvent.change(screen.getByTestId("dep-upload-input"), { target: { files: [file] } });

    const err = await screen.findByTestId("dep-upload-error");
    expect(err.textContent).toContain("存在循环依赖");
    expect(err.textContent).toContain("dependencyGraph.uploadFailed");
  });
});

describe("DependencyGraphEditor 切换文件前保留草稿", () => {
  afterEach(() => resetAppDialogQueue());

  async function editGraph(name = "草稿") {
    render(<><DependencyGraphEditor /><AppDialogHost /></>);
    fireEvent.click(await screen.findByTestId("dep-node-a"));
    fireEvent.change(screen.getByTestId("dep-edit-name"), { target: { value: name } });
  }

  function createFile() {
    fireEvent.change(screen.getByTestId("dep-new-file-name"), { target: { value: "new.yaml" } });
    fireEvent.click(screen.getByTestId("dep-new-file-create"));
  }

  it("打开另一份文件时先保存当前图", async () => {
    const transport = installTransport();
    await editGraph();
    fireEvent.click(screen.getByTestId("dep-open-files"));
    fireEvent.click((await screen.findAllByTestId("dep-file"))[1]!);
    fireEvent.click(screen.getByTestId("app-dialog-confirm"));
    expect(await screen.findByTestId("dep-node-uploaded.node")).toBeVisible();
    expect(transport.request).toHaveBeenCalledWith("dependency-graph:save", expect.objectContaining({
      nodes: [expect.objectContaining({ name: "草稿" })],
    }));
  });

  it("新建前校验失败不丢旧图，明确放弃后新图也待保存", async () => {
    const transport = installTransport();
    await editGraph("");
    createFile();
    await act(async () => { fireEvent.click(screen.getByTestId("app-dialog-confirm")); });
    expect(screen.getByTestId("dep-edit-name")).toHaveValue("");
    expect(transport.request).not.toHaveBeenCalledWith("dependency-graph:save", expect.anything());
    createFile();
    await act(async () => { fireEvent.click(screen.getByTestId("app-dialog-discard")); });
    expect(screen.queryByTestId("dep-node-a")).toBeNull();
    expect(screen.getByTestId("dep-save")).toBeEnabled();
  });

  it("上传前可取消且没有写入，选择放弃后才上传并打开", async () => {
    installTransport();
    await editGraph();
    const file = new File(["version: 1"], "other.yaml");
    const upload = () => fireEvent.change(screen.getByTestId("dep-upload-input"), { target: { files: [file] } });
    upload();
    await act(async () => { fireEvent.click(screen.getByTestId("app-dialog-cancel")); });
    expect(screen.getByTestId("dep-edit-name")).toHaveValue("草稿");
    expect(lastUpload).toBeNull();
    upload();
    fireEvent.click(screen.getByTestId("app-dialog-discard"));
    expect(await screen.findByTestId("dep-node-uploaded.node")).toBeVisible();
    expect(lastUpload?.filename).toBe("other.yaml");
  });

  it("同意保存后继续编辑，旧请求的成功响应不会丢掉新输入", async () => {
    let finishSave!: () => void;
    const savePending = new Promise<void>((resolve) => { finishSave = resolve; });
    const transport = installTransport({ savePending });
    await editGraph();
    createFile();
    fireEvent.click(screen.getByTestId("app-dialog-confirm"));
    await waitFor(() => expect(transport.request).toHaveBeenCalledWith("dependency-graph:save", expect.anything()));
    fireEvent.change(screen.getByTestId("dep-edit-name"), { target: { value: "进一步修改" } });
    await act(async () => finishSave());
    expect(screen.getByTestId("dep-edit-name")).toHaveValue("进一步修改");
    expect(screen.getByTestId("dep-save")).toBeEnabled();
  });
});

describe("DependencyGraphEditor Ctrl+C/V", () => {
  beforeEach(() => {
    localStorage.clear();
    installTransport();
  });

  it("选中后 Ctrl+C/V 粘出副本并选中，位置落盘", async () => {
    render(<DependencyGraphEditor />);
    fireEvent.click(await screen.findByTestId("dep-node-a"));
    keyDown("c", true);
    keyDown("v", true);
    expect(await screen.findByTestId("dep-node-a-copy")).toBeInTheDocument();
    const key = posKey();
    expect(key).toBeDefined();
    const stored = JSON.parse(localStorage.getItem(key!) ?? "{}") as Record<string, { x: number; y: number }>;
    expect(stored["a-copy"]).toBeDefined();
  });

  it("未选中时 Ctrl+C/V 无事发生", async () => {
    render(<DependencyGraphEditor />);
    await screen.findByTestId("dep-node-a");
    keyDown("c", true);
    keyDown("v", true);
    expect(screen.queryByTestId("dep-node-a-copy")).toBeNull();
  });
});

describe("DependencyGraphEditor Del", () => {
  beforeEach(() => {
    localStorage.clear();
    installTransport();
  });

  it("选中后按 Del 删除节点", async () => {
    render(<DependencyGraphEditor />);
    fireEvent.click(await screen.findByTestId("dep-node-a"));
    keyPress("Delete");
    expect(screen.queryByTestId("dep-node-a")).toBeNull();
  });

  it("未选中时按 Del 无事发生", async () => {
    render(<DependencyGraphEditor />);
    await screen.findByTestId("dep-node-a");
    keyPress("Delete");
    expect(screen.getByTestId("dep-node-a")).toBeInTheDocument();
  });
});

describe("DependencyGraphEditor Ctrl+Z/Y", () => {
  beforeEach(() => {
    localStorage.clear();
    installTransport();
  });

  it("Insert 后 Ctrl+Z 撤销，Ctrl+Y 重做", async () => {
    render(<DependencyGraphEditor />);
    await screen.findByTestId("dep-node-a");
    keyDown("Insert", false);
    expect(await screen.findByTestId("dep-node-new-node-2")).toBeInTheDocument();
    keyDown("z", true);
    expect(screen.queryByTestId("dep-node-new-node-2")).toBeNull();
    keyDown("y", true);
    expect(await screen.findByTestId("dep-node-new-node-2")).toBeInTheDocument();
  });

  it("删除后撤销恢复；新操作清空重做栈", async () => {
    render(<DependencyGraphEditor />);
    fireEvent.click(await screen.findByTestId("dep-node-a"));
    keyPress("Delete");
    expect(screen.queryByTestId("dep-node-a")).toBeNull();
    keyDown("z", true);
    expect(await screen.findByTestId("dep-node-a")).toBeInTheDocument();
    keyDown("Insert", false);
    await screen.findByTestId("dep-node-new-node-2");
    keyDown("y", true);
    expect(document.querySelectorAll('[data-testid^="dep-node-"]').length).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// 跨学科引用（方案 B）
//
// 场景：当前文件是物理图，其中一个节点依赖**数学**节点（外部）。
// 期望：画布上出现按学科聚合的虚拟节点；点击展开明细；保存时不把虚拟边写进文件。
// ---------------------------------------------------------------------------
const PHYS_WITH_CROSS = {
  version: 1,
  nodes: [{ id: "phys.work", name: "功", type: "concept" }],
  edges: [
    // 跨学科：数学「任意角的三角函数」→ 物理「功」
    { from: "math.trig", to: "phys.work", type: "required" },
  ],
};

/** 跨学科场景的假 transport；记录每次 save 的文件体。 */
function installCrossTransport() {
  const saves: unknown[] = [];
  const transport = {
    request: vi.fn(async (channel: string, params: Record<string, unknown>) => {
      if (channel === "dependency-graph:getFile") return PHYS_WITH_CROSS;
      if (channel === "dependency-graph:list") return { files: ["physics/high-school.yaml"] };
      if (channel === "dependency-graph:node-index") {
        return {
          nodes: [
            { id: "phys.work", name: "功", type: "concept", level: "high-school", file: "physics/high-school.yaml" },
            { id: "math.trig", name: "任意角的三角函数", type: "concept", level: "high-school", file: "mathematics/mathematics.yaml" },
          ],
        };
      }
      if (channel === "dependency-graph:saveFile") {
        // params 是平铺的（path/root/version/nodes/edges），不是嵌套的 graph 字段
        saves.push(params);
        return { ok: true, commit_hash: null };
      }
      if (channel === "dependency-graph:roots") return { roots: [] };
      return PHYS_WITH_CROSS;
    }),
  } as unknown as Transport;
  setDefaultTransport(transport);
  return { transport, saves };
}

describe("DependencyGraphEditor 跨学科引用（方案B）", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("跨学科前置聚合成虚拟节点，画在画布上", async () => {
    installCrossTransport();
    render(<DependencyGraphEditor />);
    await screen.findByTestId("dep-node-phys.work");
    const subject = await screen.findByTestId("dep-node-__subject__mathematics/mathematics.yaml");
    expect(subject).toBeInTheDocument();
    expect(subject.getAttribute("data-dep-subject-node")).toBe("1");
  });

  it("点击虚拟节点展开明细，列出具体的外部节点", async () => {
    installCrossTransport();
    render(<DependencyGraphEditor />);
    const subject = await screen.findByTestId("dep-node-__subject__mathematics/mathematics.yaml");
    expect(screen.queryByTestId("cross-subject-panel")).toBeNull();
    fireEvent.click(subject);
    expect(await screen.findByTestId("cross-subject-panel")).toBeInTheDocument();
    expect(screen.getByTestId("cross-subject-item-math.trig")).toBeInTheDocument();
  });

  it("再次点击虚拟节点收起明细", async () => {
    installCrossTransport();
    render(<DependencyGraphEditor />);
    const subject = await screen.findByTestId("dep-node-__subject__mathematics/mathematics.yaml");
    fireEvent.click(subject);
    await screen.findByTestId("cross-subject-panel");
    fireEvent.click(subject);
    expect(screen.queryByTestId("cross-subject-panel")).toBeNull();
  });

  it("保存时**不**把跨学科虚拟节点写进当前文件（防悬空边落盘）", async () => {
    const { saves } = installCrossTransport();
    render(<DependencyGraphEditor />);
    await screen.findByTestId("dep-node-phys.work");
    // 等索引生效（虚拟节点出现）
    await screen.findByTestId("dep-node-__subject__mathematics/mathematics.yaml");
    // 制造一次真实改动，让保存按钮可用
    keyDown("Insert", false);
    await screen.findByTestId("dep-node-new-node-2");
    const saveBtn = screen.getByTestId("dep-save");
    await vi.waitFor(() => expect(saveBtn).not.toBeDisabled());
    await act(async () => { fireEvent.click(saveBtn); });
    await vi.waitFor(() => expect(saves.length).toBeGreaterThan(0));
    const saved = saves[0] as { edges: Array<{ from: string; to: string }> };
    // 关键断言：落盘内容里不得出现虚拟节点 id（否则后端会静默忽略成悬空边）
    for (const e of saved.edges) {
      expect(e.from.startsWith("__subject__")).toBe(false);
      expect(e.to.startsWith("__subject__")).toBe(false);
    }
  });

  it("没有跨学科边时不显示虚拟节点（不影响普通文件）", async () => {
    installTransport();
    render(<DependencyGraphEditor />);
    await screen.findByTestId("dep-node-a");
    expect(screen.queryByTestId("dep-node-__subject__mathematics/mathematics.yaml")).toBeNull();
    expect(screen.queryByTestId("cross-subject-panel")).toBeNull();
  });
});
