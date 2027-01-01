import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  apiGetDependencyGraph,
  apiSaveDependencyGraph,
  apiGetDependencyGraphFile,
  apiSaveDependencyGraphFile,
  apiListDependencyGraphRoots,
  apiListDependencyGraphFiles,
  apiGetDependencyGraphNodeIndex,
  apiUploadDependencyGraph,
  type DepEdge,
  type DependencyGraph,
  type DepNode,
  type DepGraphRootId,
  type DepNodeIndexEntry,
} from "../../services/api/dependency-graph.js";
import { getUserId } from "../../services/config.js";
import { confirmDialog } from "../AppDialog/index.js";
import { hasCycle } from "./graph-layout.js";
import { duplicateNode as duplicateNodeInGraph, layoutColumnPositions } from "./edge-routing.js";
import { DEP_NODE_ID_PATTERN } from "./types.js";
import {
  buildCrossSubjectLayer,
  isCrossSubjectEdge,
  isSubjectNodeId,
  type ExternalNode,
  type SubjectGroup,
} from "./cross-subject.js";
import { CrossSubjectPanel } from "./CrossSubjectPanel.js";
import { DepCanvas } from "./DepCanvas.js";
import { NodePanel } from "./NodePanel.js";
import { FilePicker } from "./FilePicker.js";
import { NodeSearch } from "./NodeSearch.js";
import { joinDisplayPath } from "./file-path.js";

const DEFAULT_FILE = "graph.yaml";

/** 打开内置依赖树时优先展示的学科目录前缀（对齐 knowledge/<subject>/<file>.yaml）。 */
const PREFERRED_SEED_SUBJECT = "physics/";

/** 位置 key：按 (根, 相对路径) 隔离，避免不同文件互相污染。 */
function posKeyFor(userId: string, rootId: DepGraphRootId, relPath: string): string {
  return `knowledge-world:depGraph:${userId}:${rootId}:${encodeURIComponent(relPath)}:positions:v1`;
}

function readOverrides(key: string): Record<string, { x: number; y: number }> {
  try {
    const raw = localStorage.getItem(key);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, { x: number; y: number }>;
    }
    return {};
  } catch {
    return {};
  }
}

/**
 * 读上传文件为文本。
 * 优先 `file.text()`（现代浏览器 / Electron 渲染进程），
 * 回退 FileReader —— jsdom 没有 `File.prototype.text`（测试环境缺口），
 * 且老 WebView 也可能缺失，两条路都在标准里。
 */
function readFileText(file: File): Promise<string> {
  if (typeof file.text === "function") return file.text();
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "");
    reader.onerror = () => reject(reader.error ?? new Error("读取文件失败"));
    reader.readAsText(file);
  });
}

export function DependencyGraphEditor() {
  const { t } = useTranslation();
  const [graph, setGraph] = useState<DependencyGraph | null>(null);
  const [baseline, setBaseline] = useState<string>("");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedInfo, setSavedInfo] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [currentPath, setCurrentPath] = useState<string>(DEFAULT_FILE);
  const [currentRoot, setCurrentRoot] = useState<DepGraphRootId>("data");
  const [rootPath, setRootPath] = useState<string>("");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [newFileName, setNewFileName] = useState("");
  /** 右侧节点面板是否收起（只看图时腾地方）。 */
  const [panelCollapsed, setPanelCollapsed] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  /**
   * 搜索命中后请求画布"居中 + 闪两下"。
   * `nonce` 每次自增 ⇒ 同一个节点重复搜索也能重新触发（只传 id 时第二次不会动）。
   */
  const [focusRequest, setFocusRequest] = useState<{ id: string; nonce: number } | null>(null);
  const focusNonceRef = useRef(0);
  /**
   * 跨文件节点索引（方案 B）：`id → 节点`，来自 `/node-index`（全库 512 节点）。
   * 用于把"物理引用的数学节点"解析出来并聚合成虚拟节点。
   * 拉取失败不影响主流程（跨学科边就不显示，退化为原行为）。
   */
  const [nodeIndex, setNodeIndex] = useState<Map<string, ExternalNode>>(() => new Map());
  /** 展开查看明细的虚拟节点 id（null = 都没展开）。 */
  const [expandedSubject, setExpandedSubject] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // 手动拖动后的节点位置：只存视图（localStorage，按文件隔离），不进 YAML。
  const [posKey, setPosKey] = useState(() => posKeyFor(getUserId(), "data", DEFAULT_FILE));
  const [overrides, setOverrides] = useState<Record<string, { x: number; y: number }>>(() => {
    const key = posKeyFor(getUserId(), "data", DEFAULT_FILE);
    const stored = readOverrides(key);
    if (Object.keys(stored).length > 0) return stored;
    // 迁移：多文件之前的老 key（无路径后缀）数据沿用到默认文件。
    return readOverrides(`knowledge-world:depGraph:${getUserId()}:positions:v1`);
  });

  useEffect(() => {
    try {
      localStorage.setItem(posKey, JSON.stringify(overrides));
    } catch {
      /* 配额不足时忽略：位置只是视图偏好 */
    }
  }, [overrides, posKey]);

  // 撤销/重做：快照 {graph, overrides}，上限 50 步。图变更走 mutate 自动
  // 入栈；纯位置移动（高频）只在拖动开始时入栈一次（画布 onMoveStart）。
  const graphRef = useRef<DependencyGraph | null>(null);
  graphRef.current = graph;
  const overridesRef = useRef(overrides);
  overridesRef.current = overrides;
  const pastRef = useRef<Array<{ graph: DependencyGraph; overrides: Record<string, { x: number; y: number }> }>>([]);
  const futureRef = useRef<Array<{ graph: DependencyGraph; overrides: Record<string, { x: number; y: number }> }>>([]);

  const pushHistory = useCallback(() => {
    const g = graphRef.current;
    if (!g) return;
    pastRef.current.push({
      graph: JSON.parse(JSON.stringify(g)) as DependencyGraph,
      overrides: { ...overridesRef.current },
    });
    if (pastRef.current.length > 50) pastRef.current.shift();
    futureRef.current = [];
  }, []);

  /** 把一份图应用为当前编辑对象（含位置读取与清理）。 */
  const applyGraph = useCallback((data: DependencyGraph, relPath: string, rootId: DepGraphRootId, absRootPath: string) => {
    pastRef.current = [];
    futureRef.current = [];
    setGraph(data);
    setBaseline(JSON.stringify(data));
    setSavedInfo(null);
    setSelectedId(null);
    setCurrentPath(relPath);
    setCurrentRoot(rootId);
    setRootPath(absRootPath);
    setPickerOpen(false);
    const key = posKeyFor(getUserId(), rootId, relPath);
    setPosKey(key);
    const ids = new Set(data.nodes.map((n) => n.id));
    const stored = readOverrides(key);
    const next: Record<string, { x: number; y: number }> = {};
    for (const [id, p] of Object.entries(stored)) {
      if (ids.has(id)) next[id] = p;
    }
    setOverrides(next);
  }, []);

  const load = useCallback(async () => {
    setLoading(true); setLoadError(null);
    try {
      // 默认打开哪个文件？
      // D1 的 seed 会拷成 `<subject>/<file>.yaml` 多文件结构（如 mathematics/mathematics.yaml），
      // 而 `graph.yaml` 只是编辑器早年的存量文件（可能为空或过时）。
      // 故：优先打开指定学科的 seed 文件；没有时才回落到「排序后的第一个」，再没有才用 graph.yaml。
      // 指定物理的原因：内置依赖树的主要使用场景是物理，字母序第一位是 biology，
      // 直接取 sort()[0] 会让人每次打开都要手动切换一次学科。
      const files = await apiListDependencyGraphFiles(getUserId()).catch(() => [] as string[]);
      const seededFiles = files.filter((f) => f.includes("/")).sort();
      const seeded =
        seededFiles.find((f) => f.startsWith(PREFERRED_SEED_SUBJECT)) ?? seededFiles[0];
      if (seeded) {
        const data = await apiGetDependencyGraphFile(getUserId(), seeded, "data");
        applyGraph(data, seeded, "data", "");
        return;
      }
      const data = await apiGetDependencyGraph(getUserId());
      applyGraph(data, DEFAULT_FILE, "data", "");
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [applyGraph]);

  useEffect(() => { void load(); }, [load]);

  // 跨文件节点索引：一次拉取（失败静默降级——跨学科边不显示，其余功能不受影响）。
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const entries: DepNodeIndexEntry[] = await apiGetDependencyGraphNodeIndex(getUserId());
        if (cancelled) return;
        setNodeIndex(new Map(entries.map((e) => [e.id, e])));
      } catch {
        if (!cancelled) setNodeIndex(new Map());
      }
    })();
    return () => { cancelled = true; };
  }, []);

  /**
   * 跨学科聚合层：外部节点 → 每学科一个虚拟节点。
   * 用 `useMemo` 是因为它同时喂给画布与展开面板，重复计算没意义。
   */
  const crossSubject = useMemo(() => {
    if (!graph) return { virtualNodes: [], virtualEdges: [], groups: [] as SubjectGroup[] };
    // 索引里剔除本文件自己的节点（它们不是"外部"）
    const localIds = new Set(graph.nodes.map((n) => n.id));
    const external = new Map<string, ExternalNode>();
    for (const [id, n] of nodeIndex) if (!localIds.has(id)) external.set(id, n);
    return buildCrossSubjectLayer(graph.nodes, graph.edges, external);
  }, [graph, nodeIndex]);

  /** 画布上真正渲染的节点/边 = 本文件 + 跨学科虚拟层。 */
  const canvasNodes = useMemo(
    () => (graph ? [...graph.nodes, ...crossSubject.virtualNodes] : []),
    [graph, crossSubject.virtualNodes],
  );
  const canvasEdges = useMemo(
    () => (graph ? [...graph.edges, ...crossSubject.virtualEdges] : []),
    [graph, crossSubject.virtualEdges],
  );

  /** 展开面板当前展示的分组。 */
  const expandedGroup = useMemo(
    () => crossSubject.groups.find((g) => g.virtualId === expandedSubject) ?? null,
    [crossSubject.groups, expandedSubject],
  );

  const errors = useMemo(() => {
    if (!graph) return [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const n of graph.nodes) {
      if (!DEP_NODE_ID_PATTERN.test(n.id)) out.push(t("dependencyGraph.errBadId", { id: n.id }));
      if (seen.has(n.id)) out.push(t("dependencyGraph.errDuplicateId", { id: n.id }));
      seen.add(n.id);
      if (!n.name.trim()) out.push(t("dependencyGraph.errEmptyName", { id: n.id }));
    }
    for (const e of graph.edges) {
      // 跨学科边的一端在**别的文件**里（如物理引用数学）⇒ 不算悬空。
      // 没有这一条，物理图的每一条跨学科边都会被误报"指向不存在节点"，
      // 进而让保存按钮**永久禁用**（实测踩过）。
      const fromKnown = seen.has(e.from) || nodeIndex.has(e.from);
      const toKnown = seen.has(e.to) || nodeIndex.has(e.to);
      if (!fromKnown || !toKnown) out.push(t("dependencyGraph.errDangling", { from: e.from, to: e.to }));
      if (e.from === e.to) out.push(t("dependencyGraph.errSelfLoop", { id: e.from }));
    }
    if (hasCycle(graph.nodes, graph.edges)) out.push(t("dependencyGraph.errCycle"));
    return out;
  }, [graph, nodeIndex, t]);

  const dirty = graph ? JSON.stringify(graph) !== baseline : false;

  const confirmDiscard = useCallback(async () => {
    if (!dirty) return true;
    return confirmDialog({
      title: t("appDialog.unsavedTitle"),
      message: t("dependencyGraph.discardUnsaved"),
      confirmLabel: t("appDialog.discard"),
      tone: "warning",
    });
  }, [dirty, t]);

  /** 打开另一个文件（默认 graph.yaml 走 seed 回退，其它文件缺席则 404 报错）。 */
  const openFile = useCallback(async (rootId: DepGraphRootId, relPath: string, absRootPath: string) => {
    if (rootId === currentRoot && relPath === currentPath) { setPickerOpen(false); return; }
    if (!(await confirmDiscard())) return;
    setLoading(true); setLoadError(null);
    try {
      const data = rootId === "data" && relPath === DEFAULT_FILE
        ? await apiGetDependencyGraph(getUserId())
        : await apiGetDependencyGraphFile(getUserId(), relPath, rootId);
      applyGraph(data, relPath, rootId, absRootPath);
    } catch (err) {
      setLoadError(t("dependencyGraph.openFailed", { error: err instanceof Error ? err.message : String(err) }));
    } finally {
      setLoading(false);
    }
  }, [currentRoot, currentPath, confirmDiscard, applyGraph, t]);

  /** 新建文件：本地空图 + 脏态，保存时才真正落盘（默认落在数据目录）。 */
  const createNewFile = useCallback(async () => {
    let name = newFileName.trim().replace(/\\/g, "/").replace(/^\/+/, "");
    if (!name) return;
    if (!/\.(yaml|yml)$/i.test(name)) name += ".yaml";
    if (!(await confirmDiscard())) return;
    applyGraph({ version: 1, nodes: [], edges: [] }, name, currentRoot, rootPath);
    setNewFileName("");
  }, [newFileName, confirmDiscard, applyGraph, currentRoot, rootPath]);

  /**
   * 上传一个做好的依赖文件：读文本 → 后端校验并落盘（重名自动加学科前缀）
   * → 成功后直接打开它进入编辑。浏览器与 Electron 渲染进程都支持 file.text()，
   * 所以打包版和线上部署都能用，不需要原生文件对话框。
   */
  const handleUpload = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    // 允许连续上传同一个文件（input 不清空就不会再触发 change）
    e.target.value = "";
    if (!file) return;
    setUploading(true); setUploadError(null);
    try {
      const content = await readFileText(file);
      const res = await apiUploadDependencyGraph(getUserId(), file.name, content);
      const [data, roots] = await Promise.all([
        apiGetDependencyGraphFile(getUserId(), res.path, "data"),
        apiListDependencyGraphRoots(getUserId()).catch(() => []),
      ]);
      applyGraph(data, res.path, "data", roots.find((r) => r.id === "data")?.path ?? "");
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : String(err));
    } finally {
      setUploading(false);
    }
  }, [applyGraph]);

  const handleSave = useCallback(async () => {
    if (!graph || saving) return;
    setSaving(true); setSaveError(null);
    try {
      // 保存前剔除跨学科边：它们借用虚拟节点渲染，真实边在各学科自己的文件里。
      // 若把 `__subject__...` 写回当前文件，会产生指向不存在节点的悬空边
      // （后端加载器对悬空边是**静默忽略**的，不报错——所以必须在客户端拦住）。
      const localIds = new Set(graph.nodes.map((n) => n.id));
      const external = new Map<string, ExternalNode>();
      for (const [id, n] of nodeIndex) if (!localIds.has(id)) external.set(id, n);
      const cleanEdges = graph.edges.filter((e) => !isCrossSubjectEdge(e, localIds, external));
      // 防御：任何以虚拟前缀开头的端点都不该进文件
      const sanitized: DependencyGraph = {
        ...graph,
        edges: cleanEdges.filter((e) => !isSubjectNodeId(e.from) && !isSubjectNodeId(e.to)),
      };
      const res = currentRoot === "data" && currentPath === DEFAULT_FILE
        ? await apiSaveDependencyGraph(getUserId(), sanitized)
        : await apiSaveDependencyGraphFile(getUserId(), currentPath, sanitized, currentRoot);
      setBaseline(JSON.stringify(graph));
      const time = new Date().toLocaleString();
      setSavedInfo(res.commit_hash
        ? t("dependencyGraph.savedWithHash", { hash: res.commit_hash.slice(0, 8) })
        : t("dependencyGraph.savedAt", { time }));
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }, [graph, saving, currentPath, currentRoot, t]);

  const mutate = useCallback((fn: (g: DependencyGraph) => DependencyGraph) => {
    pushHistory();
    setGraph((prev) => (prev ? fn({ version: prev.version, nodes: [...prev.nodes], edges: [...prev.edges] }) : prev));
  }, [pushHistory]);

  /** Insert 键快速新建节点：默认概念，自动编号，建完即选中等改名。 */
  const insertNode = useCallback(() => {
    if (!graph) return;
    const taken = new Set(graph.nodes.map((n) => n.id));
    let i = graph.nodes.length + 1;
    let id = `new-node-${i}`;
    while (taken.has(id)) { i++; id = `new-node-${i}`; }
    mutate((g) => ({ ...g, nodes: [...g.nodes, { id, name: id, type: "concept" as const }] }));
    setSelectedId(id);
  }, [graph, mutate]);

  /**
   * 搜索选中节点：选中它 + 请求画布居中并闪两下。
   * nonce 自增保证"同一个节点再搜一次"也能重新触发动画。
   */
  const pickFromSearch = useCallback((id: string) => {
    setSelectedId(id);
    setFocusRequest({ id, nonce: ++focusNonceRef.current });
  }, []);

  const addNode = useCallback((draft: { id: string; name: string; type: DepNode["type"] }): string | null => {    let err: string | null = null;
    mutate((g) => {
      if (g.nodes.some((n) => n.id === draft.id)) { err = draft.id; return g; }
      return { ...g, nodes: [...g.nodes, { id: draft.id, name: draft.name, type: draft.type }] };
    });
    return err;
  }, [mutate]);

  const addEdge = useCallback((from: string, to: string, type: DepEdge["type"]): string | null => {
    if (from === to) return "self";
    let dup = false;
    mutate((g) => {
      if (g.edges.some((e) => e.from === from && e.to === to)) { dup = true; return g; }
      return { ...g, edges: [...g.edges, { from, to, type }] };
    });
    return dup ? "dup" : null;
  }, [mutate]);

  /** 锚点拖拽建边：默认 required；成环则拒绝（由画布展示错误）。 */
  const createDragEdge = useCallback((from: string, to: string): "self" | "dup" | "cycle" | null => {
    if (!graph) return "self";
    if (from === to) return "self";
    if (graph.edges.some((e) => e.from === from && e.to === to)) return "dup";
    if (hasCycle(graph.nodes, [...graph.edges, { from, to, type: "required" as const }])) return "cycle";
    addEdge(from, to, "required");
    return null;
  }, [graph, addEdge]);

  const setNodeType = useCallback((id: string, type: DepNode["type"]) => {
    mutate((g) => ({ ...g, nodes: g.nodes.map((n) => (n.id === id ? { ...n, type } : n)) }));
  }, [mutate]);

  /** 双击改名提交（空名调用方已过滤）。 */
  const renameNode = useCallback((id: string, name: string) => {
    mutate((g) => ({ ...g, nodes: g.nodes.map((n) => (n.id === id ? { ...n, name } : n)) }));
  }, [mutate]);

  /** Alt+拖拽复制：字段全拷、边不拷，返回新 id。位置由画布落到原处。 */
  const duplicateNode = useCallback((id: string): string | null => {
    if (!graph) return null;
    const r = duplicateNodeInGraph(graph.nodes, id);
    if (!r) return null;
    mutate((g) => ({ ...g, nodes: [...g.nodes.filter((n) => n.id !== r.newId), ...r.nodes.filter((n) => n.id === r.newId)] }));
    return r.newId;
  }, [graph, mutate]);

  // 剪贴板（进程内，不碰系统剪贴板）：存节点快照 + 复制时的位置。
  const clipboardRef = useRef<{ node: DepNode; pos: { x: number; y: number } } | null>(null);
  const pasteCountRef = useRef(0);

  /** Ctrl+C：复制选中节点（快照；边不带走，由粘贴时重新落位）。 */
  const copySelected = useCallback((): boolean => {
    if (!graph || !selectedId) return false;
    const node = graph.nodes.find((n) => n.id === selectedId);
    if (!node) return false;
    const auto = layoutColumnPositions(graph.nodes, graph.edges).pos;
    const cur = overrides[node.id] ?? auto.get(node.id) ?? { x: 20, y: 30 };
    clipboardRef.current = { node: { ...node }, pos: { ...cur } };
    pasteCountRef.current = 0;
    return true;
  }, [graph, selectedId, overrides]);

  /** Ctrl+V：粘贴为新节点（新 ID），每次偏移 +60 级联。 */
  const pasteClipboard = useCallback((): boolean => {
    const clip = clipboardRef.current;
    if (!clip || !graph) return false;
    const pool = graph.nodes.some((n) => n.id === clip.node.id) ? graph.nodes : [...graph.nodes, clip.node];
    const r = duplicateNodeInGraph(pool, clip.node.id);
    if (!r) return false;
    const copy = r.nodes[r.nodes.length - 1]!;
    pasteCountRef.current += 1;
    const step = pasteCountRef.current;
    const auto = layoutColumnPositions(graph.nodes, graph.edges).pos;
    const srcPos = overrides[clip.node.id] ?? auto.get(clip.node.id) ?? clip.pos;
    const px = Math.max(0, srcPos.x + 60 * step);
    const py = Math.max(0, srcPos.y + 60 * step);
    mutate((g) => ({ ...g, nodes: [...g.nodes.filter((n) => n.id !== r.newId), copy] }));
    setOverrides((prev) => ({ ...prev, [r.newId]: { x: px, y: py } }));
    setSelectedId(r.newId);
    return true;
  }, [graph, mutate, overrides]);

  const moveNode = useCallback((id: string, pos: { x: number; y: number }) => {
    setOverrides((prev) => ({ ...prev, [id]: pos }));
  }, []);

  /** 拖动开始时入栈一次（移动是高频操作，不在每次 move 入栈）。 */
  const moveStart = useCallback(() => {
    pushHistory();
  }, [pushHistory]);

  const snapshotNow = useCallback(() => ({
    graph: graphRef.current ? (JSON.parse(JSON.stringify(graphRef.current)) as DependencyGraph) : null,
    overrides: { ...overridesRef.current },
  }), []);

  const undo = useCallback((): boolean => {
    const prev = pastRef.current.pop();
    const cur = snapshotNow();
    if (!prev || !cur.graph) {
      if (prev) pastRef.current.push(prev);
      return false;
    }
    futureRef.current.push(cur as { graph: DependencyGraph; overrides: Record<string, { x: number; y: number }> });
    setGraph(prev.graph);
    setOverrides(prev.overrides);
    setSelectedId(null);
    return true;
  }, [snapshotNow]);

  const redo = useCallback((): boolean => {
    const next = futureRef.current.pop();
    const cur = snapshotNow();
    if (!next || !cur.graph) {
      if (next) futureRef.current.push(next);
      return false;
    }
    pastRef.current.push(cur as { graph: DependencyGraph; overrides: Record<string, { x: number; y: number }> });
    setGraph(next.graph);
    setOverrides(next.overrides);
    setSelectedId(null);
    return true;
  }, [snapshotNow]);

  const deleteNode = useCallback((id: string) => {
    mutate((g) => ({ ...g, nodes: g.nodes.filter((n) => n.id !== id), edges: g.edges.filter((e) => e.from !== id && e.to !== id) }));
    setOverrides((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
  }, [mutate]);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      const tag = el?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el?.isContentEditable) return;
      const mod = e.ctrlKey || e.metaKey;
      if (mod && (e.key === "c" || e.key === "C")) {
        if (copySelected()) e.preventDefault();
        return;
      }
      if (mod && (e.key === "v" || e.key === "V")) {
        if (pasteClipboard()) e.preventDefault();
        return;
      }
      if (!mod && (e.key === "Delete" || e.key === "Backspace")) {
        if (selectedId) {
          e.preventDefault();
          deleteNode(selectedId);
          setSelectedId(null);
        }
        return;
      }
      if (mod && (e.key === "z" || e.key === "Z") && !e.shiftKey) {
        if (undo()) e.preventDefault();
        return;
      }
      if ((mod && (e.key === "y" || e.key === "Y")) || (mod && (e.key === "z" || e.key === "Z") && e.shiftKey)) {
        if (redo()) e.preventDefault();
        return;
      }
      if (e.key !== "Insert") return;
      e.preventDefault();
      insertNode();
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [insertNode, copySelected, pasteClipboard, selectedId, deleteNode, undo, redo]);

  if (loading) return <div style={{ padding: 24 }}>{t("dependencyGraph.loading")}</div>;
  if (loadError || !graph) {
    return (
      <div style={{ padding: 24 }}>
        <div style={{ color: "#d32f2f" }}>{t("dependencyGraph.loadFailed", { error: loadError ?? "" })}</div>
        <button onClick={() => void load()} style={{ marginTop: 8 }}>{t("dependencyGraph.retry")}</button>
      </div>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 12, padding: "8px 16px", borderBottom: "1px solid #e0e0e0", flexShrink: 0 }}>
        <strong style={{ fontSize: 14 }}>{t("dependencyGraph.title")}</strong>
        <div style={{ position: "relative" }}>
          <button data-testid="dep-open-files" onClick={() => setPickerOpen((v) => !v)} title={joinDisplayPath(rootPath, currentPath)} style={{ padding: "6px 12px", fontSize: 13 }}>
            {t("dependencyGraph.open")} ▾
          </button>
          {pickerOpen && (
            <>
              <div style={{ position: "fixed", inset: 0, zIndex: 9 }} onClick={() => setPickerOpen(false)} />
              <FilePicker
                userId={getUserId()}
                currentRoot={currentRoot}
                currentPath={currentPath}
                onPick={(rootId, relPath) => void openFile(rootId, relPath, rootPath)}
                onClose={() => setPickerOpen(false)}
              />
            </>
          )}
        </div>
        {/* 上传一个做好的依赖文件：平铺到 dependency-graph 目录，重名自动加学科前缀 */}
        <button
          data-testid="dep-upload"
          onClick={() => fileInputRef.current?.click()}
          disabled={uploading}
          title={t("dependencyGraph.uploadHint")}
          style={{ padding: "6px 12px", fontSize: 13 }}
        >
          {uploading ? t("dependencyGraph.uploading") : t("dependencyGraph.upload")}
        </button>
        <input
          ref={fileInputRef}
          data-testid="dep-upload-input"
          type="file"
          accept=".yaml,.yml"
          style={{ display: "none" }}
          onChange={(e) => void handleUpload(e)}
        />
        <div style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
          <span style={{ fontSize: 12, color: "#666", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 360 }} title={joinDisplayPath(rootPath, currentPath)}>
            {joinDisplayPath(rootPath, currentPath)}
          </span>
          <span style={{ display: "flex", gap: 6, marginTop: 2 }}>
            <input
              data-testid="dep-new-file-name"
              value={newFileName}
              onChange={(e) => setNewFileName(e.target.value)}
              placeholder={t("dependencyGraph.newFileName")}
              style={{ width: 200, padding: "2px 6px", fontSize: 12, border: "1px solid #ccc", borderRadius: 4 }}
            />
            <button data-testid="dep-new-file-create" onClick={createNewFile} disabled={!newFileName.trim()} style={{ padding: "2px 8px", fontSize: 12 }}>
              {t("dependencyGraph.createAndOpen")}
            </button>
          </span>
        </div>
        <span style={{ fontSize: 12, color: dirty ? "#e65100" : "#2e7d32" }}>{dirty ? t("dependencyGraph.dirty") : t("dependencyGraph.clean")}</span>
        {savedInfo && <span style={{ fontSize: 12, color: "#2e7d32" }}>{savedInfo}</span>}
        <NodeSearch nodes={graph.nodes} onPick={pickFromSearch} />
        <span style={{ flex: 1 }} />
        <span style={{ fontSize: 12, color: "#999" }}>{t("dependencyGraph.insertHint")} · {t("dependencyGraph.copyPasteHint")} · {t("dependencyGraph.delHint")} · {t("dependencyGraph.undoHint")} · {t("dependencyGraph.dragHint")}</span>
        <button data-testid="dep-save" onClick={() => void handleSave()} disabled={!dirty || saving || errors.length > 0} style={{ padding: "6px 16px", fontSize: 13 }}>
          {saving ? t("dependencyGraph.saving") : t("dependencyGraph.save")}
        </button>
      </div>
      {errors.length > 0 && (
        <div style={{ padding: "4px 16px", background: "#fdecea", color: "#d32f2f", fontSize: 12, flexShrink: 0, maxHeight: 90, overflowY: "auto" }}>
          {errors.map((e, i) => <div key={i}>⚠ {e}</div>)}
        </div>
      )}
      {saveError && <div style={{ padding: "4px 16px", color: "#d32f2f", fontSize: 12 }}>{t("dependencyGraph.saveFailed", { error: saveError })}</div>}
      {uploadError && <div data-testid="dep-upload-error" style={{ padding: "4px 16px", color: "#d32f2f", fontSize: 12 }}>{t("dependencyGraph.uploadFailed", { error: uploadError })}</div>}
      <div style={{ display: "flex", flex: 1, minHeight: 0 }}>
        <DepCanvas
          graph={graph ? { ...graph, nodes: canvasNodes, edges: canvasEdges } : graph}
          selectedId={selectedId}
          onSelect={setSelectedId}
          onCreateEdge={createDragEdge}
          onSetType={setNodeType}
          onRenameNode={renameNode}
          onDuplicateNode={duplicateNode}
          onDeleteEdge={(index) => {
            // 画布下标 = 本文件边 + 跨学科虚拟边；只允许删本文件的边
            if (!graph) return;
            if (index >= graph.edges.length) return;
            mutate((g) => ({ ...g, edges: g.edges.filter((_, i) => i !== index) }));
          }}
          overrides={overrides}
          onMoveNode={moveNode}
          onMoveStart={moveStart}
          focusRequest={focusRequest}
          onClickSubjectNode={(virtualId) =>
            setExpandedSubject((cur) => (cur === virtualId ? null : virtualId))
          }
          expandedSubjectId={expandedSubject}
        />
        {panelCollapsed ? (
          <button
            data-testid="dep-panel-expand"
            onClick={() => setPanelCollapsed(false)}
            title={t("dependencyGraph.expandPanel")}
            style={{ width: 24, flexShrink: 0, borderLeft: "1px solid #e0e0e0", border: "none", background: "#fafafa", cursor: "pointer", fontSize: 14, color: "#666" }}
          >
            ‹
          </button>
        ) : (
          <>
            <button
              data-testid="dep-panel-collapse"
              onClick={() => setPanelCollapsed(true)}
              title={t("dependencyGraph.collapsePanel")}
              style={{ width: 16, flexShrink: 0, borderLeft: "1px solid #e0e0e0", border: "none", background: "#fafafa", cursor: "pointer", fontSize: 14, color: "#666", padding: 0 }}
            >
              ›
            </button>
            <NodePanel
              nodes={graph.nodes} edges={graph.edges} selectedId={selectedId} onSelect={setSelectedId}
              onAddNode={addNode}
              onUpdateNode={(id, patch) => mutate((g) => ({ ...g, nodes: g.nodes.map((n) => (n.id === id ? { ...n, ...patch } : n)) }))}
              onDeleteNode={deleteNode}
              onAddEdge={addEdge}
              onDeleteEdge={(index) => mutate((g) => ({ ...g, edges: g.edges.filter((_, i) => i !== index) }))}
            />
          </>
        )}
      </div>
      {expandedGroup && graph && (
        <CrossSubjectPanel
          group={expandedGroup}
          targetsOf={(externalId) =>
            graph.edges.filter((e) => e.from === externalId).map((e) => e.to)
          }
          nameOfLocal={(id) => graph.nodes.find((n) => n.id === id)?.name ?? id}
          onRemoveReference={(externalId, localNodeId) =>
            mutate((g) => ({
              ...g,
              edges: g.edges.filter((e) => !(e.from === externalId && e.to === localNodeId)),
            }))
          }
          onClose={() => setExpandedSubject(null)}
        />
      )}
    </div>
  );
}
