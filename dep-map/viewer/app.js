/**
 * app.js — 「前置依赖地图分析」交互层。
 *
 * 只依赖 core/depmap-core.js 与全局数据（graph.js 注入 DEP_MAP_DATA）。
 * 刻意不用框架、不用 ES module：发布产物要能直接双击 index.html 打开
 * （file:// 下浏览器会拦截外部 module 与 fetch）。
 */
(function () {
  "use strict";

  var Core = globalThis.DepMapCore;
  var Store = globalThis.DepMapStore;
  var DATA = globalThis.DEP_MAP_DATA || null;
  var DRAFT_KEY = "depmap.draft.v1";
  var POS_KEY = "depmap.positions.v1";

  // 画布几何（与 styles.css 的视觉尺寸保持一致）
  var NODE_W = 200;
  var NODE_H = 56;
  var COL_GAP = 58;
  var ROW_GAP = 26;
  var PAD = 44;
  var STEP_X = NODE_W + COL_GAP;
  var STEP_Y = NODE_H + ROW_GAP;
  var ZOOM_MIN = 0.08;
  var ZOOM_MAX = 2.4;

  var LEVEL_ORDER = ["elementary", "middle-school", "high-school", "unknown"];
  var STORAGE = {
    known: "depmap.known.v1",
    subject: "depmap.subject.v1",
    view: "depmap.view.v1",
  };

  var state = {
    dep: null,
    store: null,
    mode: "view",
    selectedEdge: null,
    overrides: {},
    linkDraft: null,
    justDragged: false,
    justTappedNode: false,
    draftTimer: null,
    subject: "all",
    level: "all",
    query: "",
    view: "map",
    selectedId: null,
    focusId: null,
    hoverId: null,
    known: new Set(),
    layout: null,
    visibleIds: new Set(),
    layoutKey: "",
    renderKey: "",
    focusStats: null,
    focusViewBefore: null,
    lastRenderedFocusId: null,
    listKey: "",
    depths: null,
    transform: { x: 0, y: 0, k: 1 },
    didInitialFit: false,
    detailCollapsed: false,
  };

  var el = {};
  var drag = null;
  var toastTimer = null;
  var nodeClipboard = null;
  var lastNodeTap = { id: null, time: 0 };

  // -------------------------------------------------------------------------
  // 启动
  // -------------------------------------------------------------------------

  function start() {
    cacheDom();

    if (!DATA || !Array.isArray(DATA.nodes) || DATA.nodes.length === 0) {
      showFatal(
        "没有找到地图数据",
        "请先运行 <code>node dep-map/scripts/build.mjs</code> 生成 graph.js，或用本地服务器打开（<code>node dep-map/scripts/serve.mjs</code>）。",
      );
      return;
    }

    try {
      state.store = Store.createStore({
        version: DATA.version || 1,
        nodes: DATA.nodes,
        edges: DATA.edges,
        subjects: DATA.subjects || [],
        title: DATA.title || "前置依赖地图",
        defaultSubject: (DATA.subjects && DATA.subjects[0] && DATA.subjects[0].id) || "mathematics",
      });
      state.dep = state.store.getDep();
    } catch (err) {
      showFatal("地图数据无法解析", String(err && err.message ? err.message : err));
      return;
    }

    loadPreferences();
    state.overrides = readOverrides();
    restoreDraft();
    state.store.subscribe(onStoreChange);
    parseHash();
    if (state.subject !== "all" && !DATA.subjects.some(function (s) { return s.id === state.subject; })) {
      state.subject = "all";
    }
    if (state.subject === "all" && !state.selectedId && DATA.subjects.length > 1) {
      // 首次打开：优先展示数学（最基础、跨学科引用最多），避免全量图过密
      var math = DATA.subjects.find(function (s) { return s.id === "mathematics"; });
      if (math && !readPref(STORAGE.subject)) state.subject = math.id;
    }

    // 草稿恢复会替换数据，subscribe 之前再同步一次索引
    state.dep = state.store.getDep();
    state.depths = state.dep.depths();
    renderShell();
    bindEvents();
    renderAll();
    renderEditBar();
    refreshNodeDatalist();
    if (state.draftRestored) setMode("edit");
  }

  function cacheDom() {
    el.subtitle = document.getElementById("subtitle");
    el.datasetMeta = document.getElementById("datasetMeta");
    el.subjectTabs = document.getElementById("subjectTabs");
    el.levelFilter = document.getElementById("levelFilter");
    el.searchInput = document.getElementById("searchInput");
    el.viewSwitch = document.getElementById("viewSwitch");
    el.main = document.getElementById("main");
    el.listTitle = document.getElementById("listTitle");
    el.listCount = document.getElementById("listCount");
    el.nodeList = document.getElementById("nodeList");
    el.stageSubject = document.getElementById("stageSubject");
    el.stageCount = document.getElementById("stageCount");
    el.btnFocus = document.getElementById("btnFocus");
    el.btnToggleDetail = document.getElementById("btnToggleDetail");
    el.canvasWrap = document.getElementById("canvasWrap");
    el.svg = document.getElementById("map");
    el.mapHint = document.getElementById("mapHint");
    el.emptyState = document.getElementById("emptyState");
    el.detailPanel = document.getElementById("detailPanel");
    el.analysisPanel = document.getElementById("analysisPanel");
    el.toast = document.getElementById("toast");
    el.btnExport = document.getElementById("btnExport");
    el.btnResetFilters = document.getElementById("btnResetFilters");
    el.btnZoomIn = document.getElementById("btnZoomIn");
    el.btnZoomOut = document.getElementById("btnZoomOut");
    el.btnZoomReset = document.getElementById("btnZoomReset");
    el.editBar = document.getElementById("editBar");
    el.dirtyDot = document.getElementById("dirtyDot");
    el.editStatus = document.getElementById("editStatus");
    el.btnEditMode = document.getElementById("btnEditMode");
    el.btnNewNode = document.getElementById("btnNewNode");
    el.btnUndo = document.getElementById("btnUndo");
    el.btnRedo = document.getElementById("btnRedo");
    el.btnImport = document.getElementById("btnImport");
    el.importInput = document.getElementById("importInput");
    el.btnExportYaml = document.getElementById("btnExportYaml");
    el.btnExportJson = document.getElementById("btnExportJson");
    el.btnDiscard = document.getElementById("btnDiscard");
    el.btnExitEdit = document.getElementById("btnExitEdit");
    el.canvasActions = document.getElementById("canvasActions");
    el.btnCanvasFocus = document.getElementById("btnCanvasFocus");
    el.btnCanvasUnfocus = document.getElementById("btnCanvasUnfocus");
    el.btnCanvasDelete = document.getElementById("btnCanvasDelete");
    el.ctxMenu = document.getElementById("ctxMenu");
    el.inlineEditor = document.getElementById("inlineEditor");
  }

  // -------------------------------------------------------------------------
  // 浏览 / 编辑模式
  // -------------------------------------------------------------------------

  function setDetailCollapsed(collapsed) {
    state.detailCollapsed = !!collapsed;
    el.main.classList.toggle("detail-collapsed", state.detailCollapsed);
    el.btnToggleDetail.textContent = state.detailCollapsed ? "展开详情" : "详情";
  }

  function setMode(mode) {
    state.mode = mode === "edit" ? "edit" : "view";
    document.body.classList.toggle("is-editing", state.mode === "edit");
    el.editBar.hidden = state.mode !== "edit";
    el.btnEditMode.hidden = state.mode === "edit";
    state.layoutKey = "";
    if (state.mode === "edit") {
      showToast("已进入编辑模式：双击改名、拖动节点、从右侧圆点拖到目标建边");
    } else {
      closeCtxMenu();
      cancelInlineEdit();
      state.selectedEdge = null;
      showToast("已退出编辑模式（未导出的修改仍保留在本页）");
    }
    renderMap();
    renderDetail();
    renderEditBar();
  }

  function renderEditBar() {
    if (!el.editBar) return;
    var dirty = state.store ? state.store.isDirty() : false;
    if (el.dirtyDot) el.dirtyDot.classList.toggle("on", dirty);
    if (el.editStatus) {
      if (!dirty) {
        el.editStatus.textContent = "未修改";
      } else {
        var v = state.store.validate();
        var hard = v.issues.filter(function (i) {
          return /CYCLE|DUPLICATE|DANGLING|SELF_LOOP|NO_NAME|INVALID/.test(i.code);
        });
        var s = state.store.stats();
        el.editStatus.textContent = hard.length
          ? "有 " + hard.length + " 个结构问题"
          : "已修改 · " + s.nodeCount + " 节点 / " + s.edgeCount + " 边";
      }
    }
    if (el.btnUndo) el.btnUndo.disabled = !state.store || !state.store.canUndo();
    if (el.btnRedo) el.btnRedo.disabled = !state.store || !state.store.canRedo();
  }

  // -------------------------------------------------------------------------
  // 偏好与 URL
  // -------------------------------------------------------------------------

  function readPref(key) {
    try { return localStorage.getItem(key); } catch { return null; }
  }
  function writePref(key, value) {
    try { localStorage.setItem(key, value); } catch { /* 隐私模式忽略 */ }
  }

  /** store 变更：同步索引与深度，强制重排，刷新所有视图。 */
  function onStoreChange() {
    state.dep = state.store.getDep();
    state.depths = state.dep.depths();
    state.layoutKey = "";
    state.listKey = "";
    if (state.selectedId && !state.dep.nodeById.has(state.selectedId)) state.selectedId = null;
    if (state.focusId && !state.dep.nodeById.has(state.focusId)) state.focusId = null;
    if (state.selectedEdge && !hasEdge(state.selectedEdge.from, state.selectedEdge.to)) state.selectedEdge = null;
    if (state.view === "analysis") renderAnalysis();
    else renderMap();
    renderEditBar();
    refreshNodeDatalist();
    if (state.draftRestored) setMode("edit");
    scheduleDraftSave();
  }

  function hasEdge(from, to) {
    return state.dep.edges.some(function (e) { return e.from === from && e.to === to; });
  }

  function readOverrides() {
    try {
      var raw = readPref(POS_KEY);
      var obj = raw ? JSON.parse(raw) : {};
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};
      var out = {};
      Object.keys(obj).forEach(function (id) {
        var p = obj[id];
        if (p && isFinite(p.x) && isFinite(p.y)) out[id] = { x: Number(p.x), y: Number(p.y) };
      });
      return out;
    } catch {
      return {};
    }
  }

  function saveOverrides() {
    writePref(POS_KEY, JSON.stringify(state.overrides));
  }

  /** 编辑草稿：防止刷新丢改动。启动时询问是否恢复。 */
  function scheduleDraftSave() {
    if (state.mode !== "edit") return;
    if (state.draftTimer) clearTimeout(state.draftTimer);
    state.draftTimer = setTimeout(function () {
      try {
        var g = state.store.plain();
        localStorage.setItem(DRAFT_KEY, JSON.stringify({ subject: state.subject, graph: g, savedAt: Date.now() }));
      } catch { /* 配额不足忽略 */ }
    }, 600);
  }

  function restoreDraft() {
    var raw = readPref(DRAFT_KEY);
    if (!raw) return;
    try {
      var draft = JSON.parse(raw);
      if (!draft || !draft.graph || !Array.isArray(draft.graph.nodes)) return;
      var when = draft.savedAt ? new Date(draft.savedAt).toLocaleString() : "上次";
      var ok = window.confirm("检测到 " + when + " 的未导出修改（" + draft.graph.nodes.length + " 个节点），是否恢复？\n选择「取消」将丢弃这份草稿。");
      if (!ok) {
        try { localStorage.removeItem(DRAFT_KEY); } catch { /* 忽略 */ }
        return;
      }
      var res = state.store.importData(
        draft.graph,
        draft.subject && draft.subject !== "all" ? draft.subject : undefined,
        { asDraft: true },
      );
      if (res.ok) {
        state.draftRestored = true;
        if (draft.subject) state.subject = draft.subject;
      }
    } catch { /* 损坏草稿忽略 */ }
  }

  function clearDraft() {
    try { localStorage.removeItem(DRAFT_KEY); } catch { /* 忽略 */ }
  }

  function loadPreferences() {
    var subject = readPref(STORAGE.subject);
    if (subject) state.subject = subject;
    var view = readPref(STORAGE.view);
    if (view === "analysis" || view === "map") state.view = view;
    try {
      var raw = readPref(STORAGE.known);
      if (raw) {
        var arr = JSON.parse(raw);
        if (Array.isArray(arr)) state.known = new Set(arr);
      }
    } catch { /* 忽略损坏的本地状态 */ }
    // 只保留仍存在于当前数据里的 id
    var valid = new Set(DATA.nodes.map(function (n) { return n.id; }));
    state.known.forEach(function (id) { if (!valid.has(id)) state.known.delete(id); });
  }

  function saveKnown() {
    writePref(STORAGE.known, JSON.stringify(Array.from(state.known)));
  }

  /** 地址 hash：#/<subject>/<nodeId>（便于把某个知识点发给别人）。 */
  function parseHash() {
    var raw = decodeURIComponent((location.hash || "").replace(/^#\/?/, ""));
    if (!raw) return;
    var parts = raw.split("/").filter(Boolean);
    if (parts.length >= 1 && parts[0]) state.subject = parts[0];
    if (parts.length >= 2 && parts[1]) state.selectedId = parts[1];
  }

  function syncHash() {
    var parts = [];
    if (state.subject && state.subject !== "all") parts.push(state.subject);
    if (state.selectedId) parts.push(state.selectedId);
    var next = parts.length ? "#/" + parts.map(encodeURIComponent).join("/") : "#/";
    if (location.hash !== next) {
      try { history.replaceState(null, "", next); } catch { location.hash = next; }
    }
  }

  // -------------------------------------------------------------------------
  // 渲染：外壳（标题 / 学科 / 学段）
  // -------------------------------------------------------------------------

  function renderShell() {
    // 用当前数据实时统计：导入 / 编辑后「全部」计数与副标题必须跟着变
    var stats = state.dep.stats();
    if (el.btnEditMode) el.btnEditMode.hidden = state.mode === "edit";
    el.subtitle.textContent =
      "学习依赖图（DAG）· " + stats.nodeCount + " 个知识点 / " + stats.edgeCount + " 条依赖 · 边方向：前置 → 目标";
    el.datasetMeta.textContent =
      (DATA.title || "前置依赖地图") +
      " ｜ " + (DATA.source && DATA.source.commit ? "数据 " + DATA.source.commit + " ｜ " : "") +
      formatDate(DATA.generatedAt);

    // 学科 tabs：从当前数据动态统计，导入的新学科也能出现
    var subjectMap = {};
    state.dep.nodes.forEach(function (n) {
      if (!subjectMap[n.subject]) {
        subjectMap[n.subject] = { id: n.subject, name: subjectName(n.subject), nodeCount: 0 };
      }
      subjectMap[n.subject].nodeCount++;
    });
    var tabs = [{ id: "all", name: "全部", nodeCount: stats.nodeCount }].concat(
      Object.keys(subjectMap).sort().map(function (k) { return subjectMap[k]; }),
    );
    el.subjectTabs.innerHTML = tabs
      .map(function (t) {
        var active = t.id === state.subject ? " active" : "";
        return (
          '<button type="button" class="tab' + active + '" data-subject="' + esc(t.id) + '" role="tab" aria-selected="' +
          (active ? "true" : "false") + '">' + esc(t.name) +
          '<span class="tab-count">' + t.nodeCount + "</span></button>"
        );
      })
      .join("");

    // 学段
    var levels = {};
    DATA.nodes.forEach(function (n) { levels[n.level || "unknown"] = (levels[n.level || "unknown"] || 0) + 1; });
    var levelIds = Object.keys(levels).sort(function (a, b) {
      var ia = LEVEL_ORDER.indexOf(a); var ib = LEVEL_ORDER.indexOf(b);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });
    el.levelFilter.innerHTML =
      '<option value="all">全部学段</option>' +
      levelIds.map(function (id) {
        return '<option value="' + esc(id) + '">' + esc(Core.labelOf(Core.LEVEL_LABELS, id)) + "（" + levels[id] + "）</option>";
      }).join("");
    el.levelFilter.value = state.level;

    // 视图
    setView(state.view, false);
  }

  function setView(view, render) {
    state.view = view;
    el.main.dataset.view = view;
    el.analysisPanel.hidden = view !== "analysis";
    Array.prototype.forEach.call(el.viewSwitch.querySelectorAll("button"), function (b) {
      var on = b.dataset.view === view;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
    });
    writePref(STORAGE.view, view);
    if (render !== false) {
      if (view === "analysis") renderAnalysis();
      else { renderMap(); }
    }
  }

  // -------------------------------------------------------------------------
  // 可见子图与布局
  // -------------------------------------------------------------------------

  function matchesBase(n) {
    if (state.subject !== "all" && n.subject !== state.subject) return false;
    if (state.level !== "all" && (n.level || "unknown") !== state.level) return false;
    return true;
  }

  /**
   * 可见节点：
   *  - 常规：学科/学段过滤后的节点 + 与它们直接相连的外部节点（跨学科引用，
   *    标记为 ghost，否则物理引用数学节点时会丢边）。
   *  - 聚焦：该节点的完整上下游闭包（忽略学科/学段过滤）。
   */
  /**
   * 当前学科/学段下的「完整图」= 本学科节点 + 直接相连的外部学科节点。
   * 聚焦时**仍然用它做布局基准**（与原编辑器一致）：只隐藏无关节点，
   * 不重排，所以聚焦节点的上下游位置不会跳走。
   */
  function getScopeGraph() {
    var dep = state.dep;
    var base = dep.nodes.filter(matchesBase);
    var baseIds = new Set(base.map(function (n) { return n.id; }));
    var extra = new Map();
    dep.edges.forEach(function (e) {
      if (baseIds.has(e.from) && !baseIds.has(e.to)) extra.set(e.to, dep.nodeById.get(e.to));
      if (baseIds.has(e.to) && !baseIds.has(e.from)) extra.set(e.from, dep.nodeById.get(e.from));
    });
    var nodes = base.concat(Array.from(extra.values()).filter(Boolean));
    var ids = new Set(nodes.map(function (n) { return n.id; }));
    var edges = dep.edges.filter(function (e) { return ids.has(e.from) && ids.has(e.to); });
    return { nodes: nodes, edges: edges, baseIds: baseIds, ghost: true };
  }

  /** 聚焦过滤：只保留该节点的上游 + 下游闭包，但位置沿用 scope 的布局。 */
  function filterByFocus(scope) {
    var dep = state.dep;
    if (!state.focusId || !dep.nodeById.has(state.focusId)) return { vis: scope, focusStats: null };

    var visibleScope = scope;
    // 聚焦节点不在当前学科（比如从深链切过来）：退回全图范围，避免过滤成空
    if (!scope.nodes.some(function (n) { return n.id === state.focusId; })) {
      visibleScope = { nodes: dep.nodes, edges: dep.edges, baseIds: new Set(), ghost: true };
    }

    var up = dep.prerequisites(state.focusId, { depth: Infinity, includeHelpful: true });
    var down = dep.dependents(state.focusId, { depth: Infinity, includeHelpful: true });
    var ids = new Set([state.focusId]);
    up.forEach(function (h) { ids.add(h.id); });
    down.forEach(function (h) { ids.add(h.id); });

    var nodes = visibleScope.nodes.filter(function (n) { return ids.has(n.id); });
    var keep = new Set(nodes.map(function (n) { return n.id; }));
    var edges = visibleScope.edges.filter(function (e) { return keep.has(e.from) && keep.has(e.to); });
    return {
      vis: { nodes: nodes, edges: edges, baseIds: new Set([state.focusId]), ghost: false },
      focusStats: { up: up.length, down: down.length },
    };
  }

  /** 子图分层深度（Kahn 最长路；环上节点落 0，保证不崩）。 */
  function computeDepths(nodes, edges) {
    var ids = new Set(nodes.map(function (n) { return n.id; }));
    var out = new Map();
    var indeg = new Map();
    var depth = new Map();
    nodes.forEach(function (n) { out.set(n.id, []); indeg.set(n.id, 0); depth.set(n.id, 0); });
    edges.forEach(function (e) {
      if (!ids.has(e.from) || !ids.has(e.to) || e.from === e.to) return;
      out.get(e.from).push(e.to);
      indeg.set(e.to, indeg.get(e.to) + 1);
    });
    var queue = nodes.filter(function (n) { return indeg.get(n.id) === 0; }).map(function (n) { return n.id; });
    var head = 0;
    while (head < queue.length) {
      var cur = queue[head++];
      var d = depth.get(cur);
      out.get(cur).forEach(function (nx) {
        if (d + 1 > depth.get(nx)) depth.set(nx, d + 1);
        indeg.set(nx, indeg.get(nx) - 1);
        if (indeg.get(nx) === 0) queue.push(nx);
      });
    }
    return depth;
  }

  function computeLayout(nodes, edges) {
    var depth = computeDepths(nodes, edges);
    var cols = new Map();
    nodes.forEach(function (n) {
      var d = depth.get(n.id) || 0;
      if (!cols.has(d)) cols.set(d, []);
      cols.get(d).push(n);
    });
    var depthKeys = Array.from(cols.keys()).sort(function (a, b) { return a - b; });
    var columns = depthKeys.map(function (d) { return cols.get(d).sort(byName); });
    if (columns.length === 0) return { pos: new Map(), width: 0, height: 0, edges: [] };

    var preds = new Map();
    var succs = new Map();
    nodes.forEach(function (n) { preds.set(n.id, []); succs.set(n.id, []); });
    edges.forEach(function (e) {
      if (!preds.has(e.to) || !succs.has(e.from)) return;
      preds.get(e.to).push(e.from);
      succs.get(e.from).push(e.to);
    });

    var colOf = new Map();
    columns.forEach(function (col, ci) { col.forEach(function (n) { colOf.set(n.id, ci); }); });

    // barycenter：前向 + 后向各两轮，减少边交叉
    for (var iter = 0; iter < 2; iter++) {
      for (var ci = 1; ci < columns.length; ci++) reorder(columns[ci], preds, columns[ci - 1], colOf, ci - 1);
      for (var cj = columns.length - 2; cj >= 0; cj--) reorder(columns[cj], succs, columns[cj + 1], colOf, cj + 1);
    }

    var maxCol = columns.reduce(function (m, c) { return Math.max(m, c.length); }, 0);
    var maxHeight = maxCol * STEP_Y - ROW_GAP;
    var pos = new Map();
    columns.forEach(function (col, ci) {
      // 顶部对齐（Sugiyama 常规做法）：短列不再垂直居中，避免基础节点漂在中间。
      col.forEach(function (n, ni) {
        pos.set(n.id, { x: PAD + ci * STEP_X, y: PAD + ni * STEP_Y });
      });
    });

    return {
      pos: pos,
      width: PAD * 2 + (columns.length - 1) * STEP_X + NODE_W,
      height: PAD * 2 + maxHeight,
      columns: columns.length,
      maxDepth: columns.length - 1,
    };
  }

  function reorder(col, links, refCol, colOf, refIndex) {
    var index = new Map();
    refCol.forEach(function (n, i) { index.set(n.id, i); });
    var ordered = col
      .map(function (n, i) {
        var refs = (links.get(n.id) || []).filter(function (id) {
          return colOf.get(id) === refIndex && index.has(id);
        });
        var sum = 0;
        refs.forEach(function (id) { sum += index.get(id); });
        return { n: n, i: i, key: refs.length ? sum / refs.length : i };
      })
      .sort(function (a, b) { return a.key - b.key || a.i - b.i; })
      .map(function (x) { return x.n; });
    col.length = 0;
    ordered.forEach(function (n) { col.push(n); });
  }

  function byName(a, b) {
    return String(a.name || a.id).localeCompare(String(b.name || b.id), "zh-Hans-CN");
  }

  // -------------------------------------------------------------------------
  // 渲染：画布
  // -------------------------------------------------------------------------

  function renderMap() {
    if (state.view !== "map") return;
    // 聚焦时以**全图**为范围：下游可能跨学科（数学 → 化学/生物），
    // 只按当前学科过滤会把它们整批丢掉，看起来就像「聚焦后没有后续」。
    var scope = state.focusId
      ? { nodes: state.dep.nodes, edges: state.dep.edges, baseIds: new Set(), ghost: true }
      : getScopeGraph();
    var focused = filterByFocus(scope);
    var vis = focused.vis;
    state.focusStats = focused.focusStats;

    // 聚焦时对**闭包子图**重排：直接前置/后继永远相邻一列，读起来最清楚。
    // （沿用全图布局会让直接下游隔好几列，看起来像"没显示后续"。）
    var layoutNodes = state.focusId ? vis.nodes : scope.nodes;
    var layoutEdges = state.focusId ? vis.edges : scope.edges;
    var layoutKey = [
      state.focusId ? "focus" : "scope",
      state.subject, state.level,
      layoutNodes.length, layoutEdges.length, state.focusId || "",
    ].join("|");
    if (layoutKey !== state.layoutKey) {
      state.layout = computeLayout(layoutNodes, layoutEdges);
      applyOverrides(state.layout);
      state.layoutKey = layoutKey;
      state.renderKey = "";
    }

    var renderKey = [state.layoutKey, state.focusId || "", vis.nodes.length, vis.edges.length].join("|");
    var rebuilt = renderKey !== state.renderKey;
    if (rebuilt) state.renderKey = renderKey;
    state.visibleIds = new Set(vis.nodes.map(function (n) { return n.id; }));

    el.stageSubject.textContent = state.focusId
      ? "聚焦：" + nameOf(state.focusId)
      : (state.subject === "all" ? "全部学科" : subjectName(state.subject));
    el.stageCount.textContent = state.focusStats
      ? vis.nodes.length + " 个节点（上游 " + state.focusStats.up + " · 下游 " + state.focusStats.down + "）· " + vis.edges.length + " 条边"
      : vis.nodes.length + " 个节点 · " + vis.edges.length + " 条边";
    var layers = state.layout ? state.layout.columns : 0;
    el.mapHint.textContent = state.focusId
      ? "聚焦模式：上游 " + state.focusStats.up + " · 下游 " + state.focusStats.down + " · 拖拽查看更远的后续"
      : "共 " + layers + " 层 · 滚轮缩放 / 拖拽平移 · 双击节点聚焦上下游 · 点「适应」看全图";

    if (vis.nodes.length === 0) {
      el.svg.innerHTML = "";
      showEmpty(
        "这个筛选下没有知识点",
        "换一个学段，或点击「全部」查看完整地图。",
      );
      return;
    }
    hideEmpty();

    if (rebuilt || !el.svg.querySelector("#viewport")) {
      el.svg.innerHTML = buildSvg(vis, state.layout);
      if (state.focusId) {
        // 只在「刚进入聚焦」时居中；标记掌握 / 改名等重建不打断用户当前位置
        if (state.lastRenderedFocusId !== state.focusId) {
          state.lastRenderedFocusId = state.focusId;
          requestAnimationFrame(function () { centerOnNode(state.focusId); });
        } else {
          applyTransform();
        }
      } else if (!state.didInitialFit) {
        state.didInitialFit = true;
        requestAnimationFrame(function () {
          if (state.selectedId) centerOnNode(state.selectedId);
          else initialView();
        });
      } else {
        applyTransform();
      }
    } else {
      updateGhostClasses(vis);
    }
    applyHighlight();
    refreshList();
    renderDetail();
    renderFocusChip();
    renderCanvasActions();
  }

  /** 手动拖动过的节点优先于自动布局；并把画布边界扩到能容纳它们。 */
  function applyOverrides(layout) {
    var touched = false;
    layout.pos.forEach(function (_p, id) {
      var o = state.overrides[id];
      if (o && isFinite(o.x) && isFinite(o.y)) {
        layout.pos.set(id, { x: Number(o.x), y: Number(o.y) });
        touched = true;
      }
    });
    if (!touched) return;
    var maxX = 0;
    var maxY = 0;
    layout.pos.forEach(function (p) {
      maxX = Math.max(maxX, p.x + NODE_W);
      maxY = Math.max(maxY, p.y + NODE_H);
    });
    layout.width = Math.max(layout.width, maxX + PAD);
    layout.height = Math.max(layout.height, maxY + PAD);
  }

  /** 画布左上角操作条：对齐原编辑器的「聚焦 / 退出聚焦 / 删除」。 */
  function renderCanvasActions() {
    if (!el.canvasActions) return;
    var hasNode = !!state.selectedId;
    var focused = !!state.focusId;
    el.btnCanvasFocus.hidden = !hasNode || focused;
    el.btnCanvasUnfocus.hidden = !focused;
    el.btnCanvasDelete.hidden = !hasNode || state.mode !== "edit";
  }

  function buildSvg(vis, layout) {
    var pos = layout.pos;
    var parts = [];
    parts.push(
      '<defs>' +
        marker("arrow", "#b9c4d3") +
        marker("arrow-up", "#6f93ee") +
        marker("arrow-down", "#f08a4b") +
        marker("arrow-path", "#7c3aed") +
      "</defs>",
    );
    parts.push('<g id="viewport" transform="translate(' + state.transform.x + "," + state.transform.y + ") scale(" + state.transform.k + ')">');

    // 边
    parts.push('<g id="edges">');
    vis.edges.forEach(function (e, i) {
      var a = pos.get(e.from);
      var b = pos.get(e.to);
      if (!a || !b) return;
      var d = edgePath(a, b);
      var cls = "edge" + (e.type === "helpful" ? " helpful" : "");
      parts.push(
        '<path class="' + cls + '" data-edge="' + i + '" data-from="' + esc(e.from) + '" data-to="' + esc(e.to) + '" d="' + d + '"></path>',
      );
    });
    parts.push("</g>");

    // 节点
    parts.push('<g id="nodes">');
    vis.nodes.forEach(function (n) {
      var p = pos.get(n.id);
      if (!p) return;
      var ghost = vis.ghost && !vis.baseIds.has(n.id);
      var known = state.known.has(n.id);
      var cls = "node type-" + (n.type || "concept");
      if (ghost) cls += " is-ghost";
      if (known) cls += " is-known";
      var pre = state.dep.directPrerequisites(n.id).length;
      var post = state.dep.directDependents(n.id).length;

      parts.push(
        '<g class="' + cls + '" data-id="' + esc(n.id) + '" transform="translate(' + p.x + "," + p.y + ')" tabindex="0" role="button" aria-label="' + esc(n.name) + '">' +
          '<rect class="node-box" width="' + NODE_W + '" height="' + NODE_H + '" rx="10"></rect>' +
          '<path class="node-bar" d="M6 0 h4 a6 6 0 0 1 6 6 v44 a6 6 0 0 1 -6 6 h-4 z"></path>' +
          '<text class="node-name" x="16" y="23">' + esc(fitName(n.name || n.id, 172)) + "</text>" +
          '<text class="node-sub" x="16" y="40">' +
            esc(Core.labelOf(Core.NODE_TYPE_LABELS, n.type)) + " · " + esc(Core.labelOf(Core.LEVEL_LABELS, n.level || "unknown")) +
            (ghost ? " · 外部" : "") +
          "</text>" +
          '<text class="node-count" x="' + (NODE_W - 13) + '" y="40" text-anchor="end">↑' + pre + " ↓" + post + "</text>" +
          (known
            ? '<g class="known-check" transform="translate(' + (NODE_W - 17) + ',14)"><circle r="6.5" fill="#e8f6ec"></circle><path d="M-3.2 0.2 l2.2 2.3 4.3-4.6" fill="none" stroke="#15803d" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"></path></g>'
            : "") +
          '<circle class="node-anchor" data-anchor="from" cx="' + (NODE_W + 5) + '" cy="' + (NODE_H / 2) + '" r="5.5"><title>拖到目标节点，建立「本节点 → 目标」的依赖</title></circle>' +
        "</g>",
      );
    });
    parts.push("</g></g>");
    return parts.join("");
  }

  function marker(id, color) {
    return (
      '<marker id="' + id + '" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">' +
      '<path d="M0 0.6 L7.2 4 L0 7.4 z" fill="' + color + '"></path></marker>'
    );
  }

  /**
   * 正交路由：从源节点右缘水平出发，在**目标列左侧的空白通道**垂直换行，
   * 再水平进入目标节点。相比直接贝塞尔，长边不会斜穿整列节点。
   */
  function edgePath(a, b) {
    var x1 = a.x + NODE_W;
    var y1 = a.y + NODE_H / 2;
    var x2 = b.x;
    var y2 = b.y + NODE_H / 2;
    var dx = x2 - x1;
    if (dx < 40) {
      // 同列或反向回指：从上方绕行
      var lift = Math.min(y1, y2) - 34;
      return (
        "M" + x1 + "," + y1 +
        " C" + (x1 + 70) + "," + lift + " " + (x2 - 70) + "," + lift + " " + x2 + "," + y2
      );
    }
    var lane = x2 - COL_GAP / 2 - 2;
    if (lane - x1 < 26) lane = x1 + dx / 2;
    var r = Math.min(10, Math.abs(y2 - y1) / 2, (lane - x1) / 2);
    if (Math.abs(y2 - y1) < 2) {
      return "M" + x1 + "," + y1 + " H" + x2;
    }
    var sy = y2 > y1 ? 1 : -1;
    return (
      "M" + x1 + "," + y1 +
      " H" + (lane - r) +
      " Q" + lane + "," + y1 + " " + lane + "," + (y1 + r * sy) +
      " V" + (y2 - r * sy) +
      " Q" + lane + "," + y2 + " " + (lane + r) + "," + y2 +
      " H" + x2
    );
  }

  /** 数据重建后，ghost class 可能变化，但布局 key 未变时只更新 class。 */
  function updateGhostClasses(vis) {
    if (!vis.ghost) return;
    Array.prototype.forEach.call(el.svg.querySelectorAll(".node"), function (g) {
      var id = g.getAttribute("data-id");
      g.classList.toggle("is-ghost", !vis.baseIds.has(id));
    });
  }

  function applyTransform() {
    var g = el.svg.querySelector("#viewport");
    if (!g) return;
    g.setAttribute("transform", "translate(" + state.transform.x + "," + state.transform.y + ") scale(" + state.transform.k + ")");
  }

  /**
   * 首屏视图：不把 28 层深的整图压成噪点，而是以可读比例从基础节点（左上）
   * 开始；想看全貌点「适应」。
   */
  function initialView() {
    var rect = el.canvasWrap.getBoundingClientRect();
    if (!rect.width) return;
    var k = Math.min(0.95, Math.max(0.66, rect.width / 1150));
    state.transform = { k: k, x: 44, y: 24 };
    applyTransform();
  }

  function fitView() {
    var layout = state.layout;
    var rect = el.canvasWrap.getBoundingClientRect();
    if (!layout || !rect.width || !layout.width) return;
    var k = Math.min((rect.width - 32) / layout.width, (rect.height - 32) / layout.height, 1.1);
    k = Math.max(0.05, Math.min(ZOOM_MAX, k));
    state.transform = {
      k: k,
      x: (rect.width - layout.width * k) / 2,
      y: (rect.height - layout.height * k) / 2,
    };
    applyTransform();
  }

  function zoomAt(clientX, clientY, factor) {
    var rect = el.canvasWrap.getBoundingClientRect();
    var px = clientX - rect.left;
    var py = clientY - rect.top;
    var t = state.transform;
    var k = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, t.k * factor));
    state.transform = {
      k: k,
      x: px - (px - t.x) * (k / t.k),
      y: py - (py - t.y) * (k / t.k),
    };
    applyTransform();
  }

  function centerOnNode(id) {
    var p = state.layout && state.layout.pos.get(id);
    if (!p) return;
    var rect = el.canvasWrap.getBoundingClientRect();
    var k = Math.max(state.transform.k, 0.5);
    state.transform = {
      k: k,
      x: rect.width / 2 - (p.x + NODE_W / 2) * k,
      y: rect.height / 2 - (p.y + NODE_H / 2) * k,
    };
    applyTransform();
  }

  /** 高亮：选中（或 hover）节点的直接前置蓝色、直接后继橙色，其余淡化。 */
  function applyHighlight() {
    // 选中一条依赖时：只高亮这条边与两端节点
    if (state.selectedEdge) {
      var ef = state.selectedEdge.from;
      var et = state.selectedEdge.to;
      Array.prototype.forEach.call(el.svg.querySelectorAll(".node"), function (g) {
        var id = g.getAttribute("data-id");
        g.classList.remove("is-selected", "is-upstream", "is-downstream");
        g.classList.toggle("dim", id !== ef && id !== et);
      });
      Array.prototype.forEach.call(el.svg.querySelectorAll(".edge"), function (p) {
        var on = p.getAttribute("data-from") === ef && p.getAttribute("data-to") === et;
        p.classList.remove("is-upstream", "is-downstream");
        p.classList.toggle("is-selected-edge", on);
        p.classList.toggle("dim", !on);
      });
      return;
    }

    var active = state.selectedId || state.hoverId;
    var up = new Set();
    var down = new Set();
    if (active && state.dep.nodeById.has(active)) {
      state.dep.directPrerequisites(active).forEach(function (p) { up.add(p.id); });
      state.dep.directDependents(active).forEach(function (p) { down.add(p.id); });
    }

    Array.prototype.forEach.call(el.svg.querySelectorAll(".node"), function (g) {
      var id = g.getAttribute("data-id");
      var isActive = id === active;
      var isUp = up.has(id);
      var isDown = down.has(id);
      g.classList.toggle("is-selected", isActive);
      g.classList.toggle("is-upstream", isUp);
      g.classList.toggle("is-downstream", isDown);
      g.classList.toggle("dim", !!active && !isActive && !isUp && !isDown);
    });

    Array.prototype.forEach.call(el.svg.querySelectorAll(".edge"), function (p) {
      var from = p.getAttribute("data-from");
      var to = p.getAttribute("data-to");
      var isUp = active && to === active && up.has(from);
      var isDown = active && from === active && down.has(to);
      p.classList.remove("is-selected-edge");
      p.classList.toggle("is-upstream", !!isUp);
      p.classList.toggle("is-downstream", !!isDown);
      p.classList.toggle("dim", !!active && !isUp && !isDown);
    });
  }

  // -------------------------------------------------------------------------
  // 渲染：左侧列表
  // -------------------------------------------------------------------------

  function filteredList() {
    var dep = state.dep;
    var q = state.query.trim().toLowerCase();
    var list = dep.nodes.filter(function (n) {
      if (state.focusId) {
        return state.visibleIds.has(n.id);
      }
      if (!matchesBase(n)) return false;
      if (!q) return true;
      return (
        String(n.name || "").toLowerCase().indexOf(q) !== -1 ||
        String(n.id || "").toLowerCase().indexOf(q) !== -1 ||
        String(n.description || "").toLowerCase().indexOf(q) !== -1
      );
    });
    list.sort(function (a, b) {
      var da = state.depths.get(a.id) || 0;
      var db = state.depths.get(b.id) || 0;
      return da - db || byName(a, b);
    });
    return list;
  }

  /**
   * 列表只在「筛选条件 / 掌握集合」变化时重建；仅切换选中时改 class，
   * 避免每次点节点都重建数百个 DOM 并丢掉滚动位置。
   */
  function refreshList() {
    var key = [state.subject, state.level, state.query, state.focusId || "", state.known.size].join("|");
    if (key !== state.listKey) {
      state.listKey = key;
      renderList();
    } else {
      updateListSelection();
    }
  }

  function updateListSelection() {
    Array.prototype.forEach.call(el.nodeList.querySelectorAll(".node-item"), function (item) {
      var on = item.getAttribute("data-id") === state.selectedId;
      item.classList.toggle("selected", on);
      item.setAttribute("aria-selected", on ? "true" : "false");
      if (on && item.scrollIntoView) {
        item.scrollIntoView({ block: "nearest" });
      }
    });
  }

  function renderList() {
    var list = filteredList();
    el.listTitle.textContent = state.focusId ? "聚焦范围内" : "知识点";
    el.listCount.textContent = "(" + list.length + ")";
    if (list.length === 0) {
      el.nodeList.innerHTML = '<div class="list-empty">没有匹配的知识点<br>试试更短的关键词，或重置筛选</div>';
      return;
    }
    el.nodeList.innerHTML = list
      .map(function (n) {
        var sel = n.id === state.selectedId ? " selected" : "";
        var known = state.known.has(n.id) ? " known" : "";
        var pre = state.dep.directPrerequisites(n.id).length;
        var post = state.dep.directDependents(n.id).length;
        return (
          '<button type="button" role="option" aria-selected="' + (sel ? "true" : "false") +
            '" class="node-item' + sel + known + '" data-id="' + esc(n.id) + '">' +
            '<div class="node-item-top">' +
              '<i class="type-dot ' + esc(n.type || "concept") + '"></i>' +
              '<span class="node-item-name">' + esc(n.name) + "</span>" +
              (state.known.has(n.id) ? knownBadge() : "") +
            "</div>" +
            '<div class="node-item-meta">' +
              "<span>" + esc(Core.labelOf(Core.LEVEL_LABELS, n.level || "unknown")) + "</span>" +
              "<span>·</span><span>前置 " + pre + "</span>" +
              "<span>·</span><span>后继 " + post + "</span>" +
            "</div>" +
            '<div class="node-item-id">' + esc(n.id) + "</div>" +
          "</button>"
        );
      })
      .join("");
  }

  function knownBadge() {
    return (
      '<span class="known-badge"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.2 6.4 11l6-6.4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>已掌握</span>'
    );
  }

  // -------------------------------------------------------------------------
  // 渲染：详情
  // -------------------------------------------------------------------------

  function renderDetail() {
    if (state.selectedEdge) { renderEdgeDetail(); return; }
    var dep = state.dep;
    var id = state.selectedId;
    if (!id || !dep.nodeById.has(id)) {
      el.detailPanel.classList.remove("open");
      el.detailPanel.innerHTML =
        '<div class="detail-empty">' +
          '<div class="big"><svg viewBox="0 0 24 24" width="22" height="22"><circle cx="6" cy="6" r="2.4" fill="none" stroke="currentColor" stroke-width="1.7"/><circle cx="18" cy="18" r="2.4" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M8.4 8.4 15.6 15.6" stroke="currentColor" stroke-width="1.7"/><circle cx="18" cy="6" r="2.4" fill="none" stroke="currentColor" stroke-width="1.7"/></svg></div>' +
          "<strong>选择一个知识点</strong>" +
          "<p>点击图上节点或左侧列表，查看它的前置、后继与学习路径。</p>" +
          "<p>双击节点可以只看它的上下游闭包。</p>" +
        "</div>";
      return;
    }

    var n = dep.nodeById.get(id);
    var pre = dep.directPrerequisites(id);
    var post = dep.directDependents(id);
    var indirect = dep.prerequisites(id, { depth: 3, includeHelpful: true });
    var impact = dep.impact(id);
    var known = state.known.has(id);
    var plan = state.known.size > 0 ? dep.learningPlan(Array.from(state.known), id) : null;

    var html = [];
    html.push('<div class="detail-head">');
    html.push('<div class="detail-title-row"><div class="detail-title">' + esc(n.name) + "</div>");
    html.push('<button type="button" class="icon-btn" data-action="close-detail" title="关闭">✕</button></div>');
    html.push('<div class="detail-id">' + esc(n.id) + "</div>");
    html.push('<div class="badges">');
    html.push('<span class="badge ' + esc(n.type) + '">' + esc(Core.labelOf(Core.NODE_TYPE_LABELS, n.type)) + "</span>");
    html.push('<span class="badge level">' + esc(Core.labelOf(Core.LEVEL_LABELS, n.level || "unknown")) + "</span>");
    html.push('<span class="badge level">' + esc(subjectName(n.subject)) + "</span>");
    if (known) html.push('<span class="badge known">已掌握</span>');
    html.push("</div>");
    if (n.description) html.push('<div class="detail-desc">' + esc(n.description) + "</div>");
    html.push("</div>");

    html.push('<div class="detail-body">');
    html.push('<div class="action-row">');
    html.push('<button type="button" class="btn ' + (known ? "ok" : "primary") + '" data-action="toggle-known">' +
      (known ? "取消已掌握" : "标记为已掌握") + "</button>");
    html.push('<button type="button" class="btn" data-action="focus">聚焦上下游</button>');
    html.push('<button type="button" class="btn" data-action="copy-report">复制报告</button>');
    html.push("</div>");

    html.push('<div class="metric-row">');
    html.push('<div class="metric"><b>' + pre.length + "</b><span>直接前置</span></div>");
    html.push('<div class="metric"><b>' + post.length + "</b><span>直接后继</span></div>");
    html.push('<div class="metric"><b>' + impact.total + "</b><span>影响节点</span></div>");
    html.push("</div>");

    if (state.mode === "edit") html.push(nodeEditForm(n));

    html.push(section("直接前置", pre.length, pre.length
      ? '<div class="dep-list">' + pre.map(depItem).join("") + "</div>"
      : '<div class="notice ok">没有前置 —— 这是该学科的基础节点。</div>'));

    html.push(section("直接后继", post.length, post.length
      ? '<div class="dep-list">' + post.map(depItem).join("") + "</div>"
      : '<div class="notice">没有后继 —— 这是该学科的末端节点。</div>'));

    if (indirect.length) {
      var groups = new Map();
      indirect.forEach(function (h) {
        if (!groups.has(h.depth)) groups.set(h.depth, []);
        groups.get(h.depth).push(h);
      });
      var groupHtml = Array.from(groups.keys()).sort(function (a, b) { return a - b; }).map(function (d) {
        return (
          '<div class="dep-group"><div class="dep-group-head">深度 ' + d + " · " + groups.get(d).length + " 个节点</div>" +
          '<div class="dep-list">' + groups.get(d).map(function (h) {
            return depItem({ id: h.id, name: h.name, type: h.type, requiredLevel: h.requiredLevel });
          }).join("") + "</div></div>"
        );
      }).join("");
      html.push(section("间接前置（3 层内）", indirect.length, groupHtml));
    }

    if (plan) {
      var body;
      if (plan.missing.length === 0) {
        body = '<div class="notice ok">按你标记的已掌握集合，这个知识点的必需前置已经齐了。</div>';
      } else {
        var shown = plan.missing.slice(0, 12);
        var rest = plan.missing.length - shown.length;
        var rows = shown.map(function (item, i) {
          return (
            '<div class="plan-item">' +
              '<span class="idx">' + (i + 1) + "</span>" +
              '<span class="name">' + esc(item.name) + "</span>" +
              '<span class="base">深度 ' + item.depth + "</span>" +
            "</div>"
          );
        }).join("");
        if (rest > 0) {
          rows += '<div class="muted" style="padding:3px 6px 3px 32px;font-size:11px">… 中间还有 ' + rest + " 步</div>";
        }
        rows +=
          '<div class="plan-item target">' +
            '<span class="idx">' + (plan.missing.length + 1) + "</span>" +
            '<span class="name">' + esc(plan.target.name) + "</span>" +
            '<span class="base">目标</span>' +
          "</div>";
        body =
          '<div class="notice">还缺 <b>' + plan.missing.length + "</b> 个必需前置（已具备 " + plan.knownCount + " / " + plan.needCount + "）。按由基础到目标的顺序：</div>" +
          '<div class="plan-list" style="margin-top:8px">' + rows + "</div>";
      }
      html.push(section("从当前进度出发", plan.missing.length, body));
    }

    html.push("</div>");
    el.detailPanel.innerHTML = html.join("");
    el.detailPanel.classList.add("open");
  }

  /** 编辑模式下的节点属性表单。用 change（失焦/回车）提交，避免每敲一个字就重建 SVG。 */
  function nodeEditForm(n) {
    var levels = [
      ["elementary", "小学"],
      ["middle-school", "初中"],
      ["high-school", "高中"],
      ["unknown", "未标注"],
    ];
    var typeOptions = ["concept", "skill", "experience"].map(function (t) {
      return '<option value="' + t + '"' + (n.type === t ? " selected" : "") + ">" +
        esc(Core.labelOf(Core.NODE_TYPE_LABELS, t)) + "</option>";
    }).join("");
    var levelOptions = levels.map(function (lv) {
      return '<option value="' + lv[0] + '"' + (n.level === lv[0] ? " selected" : "") + ">" + lv[1] + "</option>";
    }).join("");

    var foreign = state.subject !== "all" && n.subject !== state.subject;
    return (
      '<div class="edit-form">' +
        "<h3>编辑节点</h3>" +
        (foreign
          ? '<div class="notice" style="margin-bottom:9px">这是「' + esc(subjectName(n.subject)) + '」的节点（虚线外部节点）。修改会保留在当前页面，但导出当前学科 YAML 时不会包含它——请切到该学科再导出。</div>'
          : "") +
        '<div class="field"><label>名称（回车或失焦保存）</label>' +
          '<input data-edit="name" value="' + esc(n.name) + '" /></div>' +
        '<div class="field-row">' +
          '<div class="field"><label>类型</label><select data-edit="type">' + typeOptions + "</select></div>" +
          '<div class="field"><label>学段</label><select data-edit="level">' + levelOptions + "</select></div>" +
        "</div>" +
        '<div class="field"><label>描述</label><textarea data-edit="description">' + esc(n.description || "") + "</textarea></div>" +
        '<div class="edit-actions">' +
          '<button type="button" class="btn" data-action="duplicate-node">复制节点</button>' +
          '<button type="button" class="btn danger" data-action="delete-node">删除节点</button>' +
        "</div>" +
      "</div>" +
      '<div class="edit-form">' +
        "<h3>添加依赖</h3>" +
        '<div class="field-row">' +
          '<div class="field"><label>方向</label><select id="depDir">' +
            '<option value="pre">它 → 当前节点（添加前置）</option>' +
            '<option value="post">当前节点 → 它（添加后继）</option>' +
          "</select></div>" +
          '<div class="field"><label>类型</label><select id="depType">' +
            '<option value="required">必需</option><option value="helpful">建议一起学</option>' +
          "</select></div>" +
        "</div>" +
        '<div class="field"><label>另一个知识点</label>' +
          '<input id="depNodeInput" list="allNodesGlobal" placeholder="输入名称或 ID" autocomplete="off" /></div>' +
        '<button type="button" class="btn primary" data-action="add-dep">添加依赖</button>' +
      "</div>"
    );
  }

  /** 选中一条依赖时的右侧详情。 */
  function renderEdgeDetail() {
    var sel = state.selectedEdge;
    var edge = state.dep.edges.find(function (e) { return e.from === sel.from && e.to === sel.to; });
    if (!edge) { state.selectedEdge = null; renderDetail(); return; }
    var from = state.dep.nodeById.get(edge.from);
    var to = state.dep.nodeById.get(edge.to);
    if (!from || !to) { state.selectedEdge = null; renderDetail(); return; }

    var html = [];
    html.push('<div class="detail-head">');
    html.push('<div class="detail-title-row"><div class="detail-title">依赖关系</div>');
    html.push('<button type="button" class="icon-btn" data-action="close-detail" title="关闭">✕</button></div>');
    html.push('<div class="detail-id">' + esc(edge.from) + " → " + esc(edge.to) + "</div>");
    html.push('<div class="badges">');
    html.push('<span class="badge ' + (edge.type === "helpful" ? "skill" : "concept") + '">' +
      (edge.type === "helpful" ? "建议一起学" : "必需前置") + "</span>");
    if (edge.required_level) {
      html.push('<span class="badge level">需达到：' + esc(Core.labelOf(Core.MASTERY_LABELS, edge.required_level)) + "</span>");
    }
    html.push("</div>");
    html.push('<div class="detail-desc">读作：学「' + esc(to.name) + "」之前，先学「" + esc(from.name) + "」" +
      (edge.type === "helpful" ? "（建议，不是硬门槛）" : "（必需）") + "。</div>");
    html.push("</div>");

    html.push('<div class="detail-body">');
    html.push('<div class="dep-list">');
    html.push('<button type="button" class="dep-item" data-goto="' + esc(from.id) + '"><span class="name">前置：' + esc(from.name) + '</span><span class="arrow">›</span></button>');
    html.push('<button type="button" class="dep-item" data-goto="' + esc(to.id) + '"><span class="name">目标：' + esc(to.name) + '</span><span class="arrow">›</span></button>');
    html.push("</div>");

    if (state.mode === "edit") {
      html.push('<div class="edit-form"><h3>编辑依赖</h3>');
      html.push('<div class="field"><label>类型</label><select id="edgeTypeSelect">' +
        '<option value="required"' + (edge.type === "required" ? " selected" : "") + ">必需前置</option>" +
        '<option value="helpful"' + (edge.type === "helpful" ? " selected" : "") + ">建议一起学</option>" +
        "</select></div>");
      html.push('<div class="edit-actions"><button type="button" class="btn danger" data-action="delete-edge">删除这条依赖</button></div>');
      html.push("</div>");
    }
    html.push("</div>");

    el.detailPanel.innerHTML = html.join("");
    el.detailPanel.classList.add("open");
  }

  function addDependencyFromForm() {
    var input = document.getElementById("depNodeInput");
    var dirEl = document.getElementById("depDir");
    var typeEl = document.getElementById("depType");
    if (!input || !dirEl || !typeEl || !state.selectedId) return;
    var q = input.value.trim();
    if (!q) { showToast("先输入另一个知识点的名称或 ID"); return; }
    var r = state.dep.getNode(q);
    if (!r.exact) {
      if (r.candidates.length) {
        showToast("「" + q + "」有多个候选：" + r.candidates.slice(0, 3).map(function (c) { return c.name; }).join("、") + "…请用完整名称或 ID");
      } else {
        showToast("找不到「" + q + "」");
      }
      return;
    }
    if (r.exact.id === state.selectedId) { showToast("不能连自己"); return; }
    var from = dirEl.value === "pre" ? r.exact.id : state.selectedId;
    var to = dirEl.value === "pre" ? state.selectedId : r.exact.id;
    var res = state.store.addEdge(from, to, typeEl.value);
    if (res.ok) {
      input.value = "";
      showToast("已添加：" + nameOf(from) + " → " + nameOf(to));
    } else {
      showToast(res.message || "添加失败");
    }
  }

  /** 全局 datalist：详情表单与路径分析共用，名称作为 value、ID 作为说明。 */
  function refreshNodeDatalist() {
    var dl = document.getElementById("allNodesGlobal");
    if (!dl) return;
    dl.innerHTML = state.dep.nodes.map(function (n) {
      return '<option value="' + esc(n.name) + '">' + esc(n.id) + "</option>";
    }).join("");
  }

  function section(title, count, body) {
    return (
      '<div class="section"><div class="section-head"><h3>' + esc(title) + "</h3>" +
      '<span class="count">' + count + "</span></div>" + body + "</div>"
    );
  }

  function depItem(d) {
    var tag = d.type === "helpful" ? '<span class="tag helpful">建议</span>' : '<span class="tag required">必需</span>';
    var mastery = d.requiredLevel
      ? '<span class="tag mastery">' + esc(Core.labelOf(Core.MASTERY_LABELS, d.requiredLevel)) + "</span>"
      : "";
    return (
      '<button type="button" class="dep-item" data-goto="' + esc(d.id) + '">' +
        '<span class="name">' + esc(d.name || d.id) + "</span>" + mastery + tag +
        '<span class="arrow">›</span></button>'
    );
  }

  // -------------------------------------------------------------------------
  // 渲染：分析视图
  // -------------------------------------------------------------------------

  function renderAnalysis() {
    if (state.view !== "analysis") return;
    var dep = state.dep;
    var stats = dep.stats();
    var critical = dep.criticalNodes({ limit: 12 });
    var roots = dep.roots();
    var leaves = dep.leaves();
    var isolated = dep.isolated();
    var issues = (DATA.issues || []).slice();
    var subjStats = (DATA.subjects || []).map(function (s) {
      var total = dep.nodes.filter(function (n) { return n.subject === s.id; }).length;
      var knownCount = dep.nodes.filter(function (n) { return n.subject === s.id && state.known.has(n.id); }).length;
      return { id: s.id, name: s.name, total: total, known: knownCount };
    });
    var maxSubject = subjStats.reduce(function (m, s) { return Math.max(m, s.total); }, 0) || 1;
    var levelCounts = {};
    dep.nodes.forEach(function (n) { levelCounts[n.level || "unknown"] = (levelCounts[n.level || "unknown"] || 0) + 1; });
    var maxLevel = Object.keys(levelCounts).reduce(function (m, k) { return Math.max(m, levelCounts[k]); }, 0) || 1;

    var html = [];

    // 概览
    html.push(
      '<div class="card wide"><div class="card-head"><h2>数据概览</h2><p>' +
        esc(DATA.title || "前置依赖地图") + " · " + formatDate(DATA.generatedAt) +
      "</p></div>" +
      '<div class="kpi-grid">' +
        kpi(stats.nodeCount, "知识点", "accent") +
        kpi(stats.edgeCount, "依赖边", "") +
        kpi(stats.crossSubjectCount, "跨学科依赖", "") +
        kpi(stats.subjectCount, "学科", "") +
        kpi(stats.rootCount, "基础节点（无前置）", "ok") +
        kpi(stats.leafCount, "末端节点（无后继）", "") +
        kpi(stats.maxDepth, "最大依赖深度", "") +
        kpi(stats.cycleCount, "环（必须为 0）", stats.cycleCount ? "warn" : "ok") +
      "</div></div>",
    );

    // 读图说明
    html.push(
      '<div class="card wide"><div class="card-head"><h2>如何读这张地图</h2><p>方向、颜色与线型</p></div>' +
      '<div class="guide-grid">' +
        '<div class="guide-item"><h4>方向</h4><p>从左到右：左边是前置，右边是目标。A → B 读作「学 B 之前先会 A」。</p></div>' +
        '<div class="guide-item"><h4>节点</h4><p><i class="type-dot"></i>概念　<i class="type-dot skill"></i>技能　<i class="type-dot experience"></i>经验。虚线框表示跨学科引用的外部节点。</p></div>' +
        '<div class="guide-item"><h4>连线</h4><p>实线 = 必需前置；虚线 = 建议一起学，不是硬门槛。节点右下角的 ↑n ↓m 是直接前置/后继数。</p></div>' +
        '<div class="guide-item"><h4>数据</h4><p>来自 knowledge/*.yaml，构建时校验：' + stats.nodeCount + ' 个知识点、' + stats.edgeCount + ' 条依赖、环 ' + stats.cycleCount + ' 个。</p></div>' +
      "</div></div>",
    );

    // 关键基础节点
    html.push(
      '<div class="card"><div class="card-head"><h2>关键基础节点</h2><p>按传递后继数排序 —— 补上它们收益最大</p></div>' +
      '<table class="rank-table"><thead><tr><th>知识点</th><th>学科</th><th>直接影响</th><th>总影响</th></tr></thead><tbody>' +
      critical.map(function (c) {
        return (
          "<tr><td><button type=\"button\" class=\"node-link\" data-goto=\"" + esc(c.id) + "\">" + esc(c.name) +
            '<div class="sub">' + esc(c.id) + "</div></button></td>" +
          "<td>" + esc(subjectName(c.subject)) + "</td>" +
          '<td class="num">' + c.direct + "</td>" +
          '<td class="num">' + c.total + "</td></tr>"
        );
      }).join("") +
      "</tbody></table></div>",
    );

    // 学科分布 + 学段分布
    html.push(
      '<div class="card"><div class="card-head"><h2>学科与学段分布</h2><p>节点数 / 已标记掌握</p></div>' +
      '<div class="bar-list">' +
      subjStats.map(function (s) {
        return (
          '<div class="bar-row"><span class="label">' + esc(s.name) + "</span>" +
          '<div class="bar-track"><div class="bar-fill" style="width:' + Math.round((s.total / maxSubject) * 100) + '%"></div></div>' +
          '<span class="val">' + s.total + ' <i>· 掌握 ' + s.known + "</i></span></div>"
        );
      }).join("") +
      "</div>" +
      '<h3 class="mini-title">按学段</h3>' +
      '<div class="bar-list">' +
      LEVEL_ORDER.filter(function (k) { return levelCounts[k]; }).map(function (k) {
        return (
          '<div class="bar-row"><span class="label">' + esc(Core.labelOf(Core.LEVEL_LABELS, k)) + "</span>" +
          '<div class="bar-track"><div class="bar-fill alt" style="width:' + Math.round((levelCounts[k] / maxLevel) * 100) + '%"></div></div>' +
          '<span class="val">' + levelCounts[k] + " 节点</span></div>"
        );
      }).join("") +
      "</div>" +
      '<div style="margin-top:14px" class="muted">已标记掌握 ' + state.known.size + " / " + stats.nodeCount + " 个节点</div>" +
      "</div>",
    );

    // 路径分析
    html.push(
      '<div class="card wide"><div class="card-head"><h2>学习路径分析</h2><p>只沿「前置 → 目标」方向计算，helpful 边不参与硬性缺口</p></div>' +
      '<div class="path-form">' +
        '<div class="field"><label for="pathFrom">起点（已掌握的知识）</label>' +
          '<input id="pathFrom" list="allNodes" placeholder="输入名称或 ID，如：加法" autocomplete="off" /></div>' +
        '<div class="field"><label for="pathTo">目标（想学的知识）</label>' +
          '<input id="pathTo" list="allNodes" placeholder="输入名称或 ID，如：除法" autocomplete="off" /></div>' +
        '<button type="button" class="btn primary" id="btnPath">查路径</button>' +
      "</div>" +
      '<datalist id="allNodes">' + dep.nodes.map(function (n) {
        return '<option value="' + esc(n.name) + '">' + esc(n.id) + "</option>";
      }).join("") + "</datalist>" +
      '<div class="path-result" id="pathResult"></div></div>',
    );

    // 数据质量
    var qualityRows = [];
    if (stats.cycleCount === 0) {
      qualityRows.push('<div class="issue ok">环检测通过 —— 图是合法的有向无环图（DAG）。</div>');
    } else {
      qualityRows.push('<div class="issue">检测到 ' + stats.cycleCount + " 个环，依赖关系不自洽。</div>");
    }
    if (isolated.length === 0) {
      qualityRows.push('<div class="issue ok">没有孤立节点 —— 所有知识点都至少连着一条依赖。</div>');
    } else {
      qualityRows.push('<div class="issue">' + isolated.length + " 个孤立节点（既无前置也无后继）：" +
        isolated.slice(0, 8).map(function (n) { return esc(n.name); }).join("、") +
        (isolated.length > 8 ? "…" : "") + "</div>");
    }
    if (issues.length === 0) {
      qualityRows.push('<div class="issue ok">构建期没有数据规整告警。</div>');
    } else {
      issues.slice(0, 12).forEach(function (i) {
        qualityRows.push('<div class="issue"><code>' + esc(i.code) + "</code><span>" + esc(i.message) + "</span></div>");
      });
      if (issues.length > 12) qualityRows.push('<div class="muted" style="font-size:11px">… 其余 ' + (issues.length - 12) + " 条见 graph.json 的 issues</div>");
    }
    html.push(
      '<div class="card"><div class="card-head"><h2>数据质量</h2><p>构建期校验</p></div>' +
      '<div class="issue-list">' + qualityRows.join("") + "</div>" +
      '<div style="margin-top:12px" class="muted">基础节点 ' + roots.length + " ｜ 末端节点 " + leaves.length + " ｜ 孤立的 " + isolated.length + "</div></div>",
    );

    // 如何使用
    html.push(
      '<div class="card"><div class="card-head"><h2>给别人用 / 给 AI 用</h2><p>数据与查询接口</p></div>' +
      '<div class="issue-list">' +
        '<div class="issue ok">网页发布：把 <code>dep-map/dist/</code> 整个目录传到任意静态托管即可。</div>' +
        '<div class="issue ok">单文件：构建时加 <code>--single-file</code>，得到一个可双击打开的 HTML。</div>' +
        '<div class="issue ok">给 AI：使用 <code>graph.json</code> + <code>AI-GUIDE.md</code> 里的提示词与查询约定。</div>' +
        '<div class="issue ok">查询 API：<code>DepMapCore.createDepMap(data)</code>，详见 AI-GUIDE.md。</div>' +
      "</div>" +
      '<div style="margin-top:10px"><button type="button" class="btn ghost" data-action="copy-report">复制完整分析报告</button></div></div>',
    );

    el.analysisPanel.innerHTML = html.join("");
    bindPathForm();
  }

  function kpi(value, label, tone) {
    return '<div class="kpi ' + (tone || "") + '"><b>' + value + "</b><span>" + label + "</span></div>";
  }

  // -------------------------------------------------------------------------
  // 分析：路径查询
  // -------------------------------------------------------------------------

  function bindPathForm() {
    var btn = document.getElementById("btnPath");
    if (!btn) return;
    btn.addEventListener("click", runPathQuery);
    ["pathFrom", "pathTo"].forEach(function (id) {
      var input = document.getElementById(id);
      if (input) input.addEventListener("keydown", function (e) { if (e.key === "Enter") runPathQuery(); });
    });
  }

  function resolveInput(value) {
    var res = state.dep.getNode(value);
    if (res.exact) return { node: res.exact };
    if (res.candidates.length > 0) return { candidates: res.candidates };
    return { candidates: [] };
  }

  function runPathQuery() {
    var fromEl = document.getElementById("pathFrom");
    var toEl = document.getElementById("pathTo");
    var out = document.getElementById("pathResult");
    if (!fromEl || !toEl || !out) return;
    var fromRaw = fromEl.value.trim();
    var toRaw = toEl.value.trim();
    if (!fromRaw || !toRaw) {
      out.innerHTML = '<div class="notice">起点和目标都要填。</div>';
      return;
    }
    var a = resolveInput(fromRaw);
    var b = resolveInput(toRaw);
    if (!a.node) {
      out.innerHTML = candidateNotice("起点", fromRaw, a.candidates);
      return;
    }
    if (!b.node) {
      out.innerHTML = candidateNotice("目标", toRaw, b.candidates);
      return;
    }
    if (a.node.id === b.node.id) {
      out.innerHTML = '<div class="notice">起点和目标相同：' + esc(a.node.name) + "。</div>";
      return;
    }

    var p = state.dep.path(a.node.id, b.node.id);
    if (p) {
      out.innerHTML =
        '<div class="muted" style="margin-bottom:8px">有向路径（' + (p.ids.length - 1) + " 步）：</div>" +
        '<div class="path-chain">' + p.nodes.map(function (n, i) {
          var cls = i === 0 ? " start" : (i === p.nodes.length - 1 ? " target" : "");
          return (i ? '<span class="path-arrow">→</span>' : "") +
            '<button type="button" class="path-node' + cls + '" data-goto="' + esc(n.id) + '">' + esc(n.name) + "</button>";
        }).join("") + "</div>";
      return;
    }

    // 没有有向通路：给出「目标需要什么 + 起点是否是其中之一」的解释
    var plan = state.dep.learningPlan([a.node.id], b.node.id);
    var direct = plan && plan.missing.some(function (m) { return m.id === a.node.id; });
    var upB = state.dep.prerequisites(b.node.id, { depth: Infinity, includeHelpful: false });
    var aIsAncestor = upB.some(function (h) { return h.id === a.node.id; });
    if (aIsAncestor) {
      out.innerHTML = '<div class="notice">「' + esc(a.node.name) + "」是「" + esc(b.node.name) +
        "」的间接前置，但没有单向最短路径可达（可能经由 helpful 边或方向不连续）。</div>";
      return;
    }
    out.innerHTML =
      '<div class="notice">「' + esc(b.node.name) + "」不依赖「" + esc(a.node.name) +
      "」，所以不存在从它到目标的学习路径。" +
      (direct ? "" : "你可以改查「" + esc(b.node.name) + "」的前置链。") + "</div>" +
      '<div class="path-chain" style="margin-top:10px">' +
      '<span class="path-node target">' + esc(b.node.name) + "</span>" +
      '<span class="path-arrow">需要先学</span>' +
      (state.dep.directPrerequisites(b.node.id).slice(0, 8).map(function (d) {
        return '<button type="button" class="path-node" data-goto="' + esc(d.id) + '">' + esc(d.name) + "</button>";
      }).join('<span class="path-arrow">/</span>') || '<span class="muted">无硬性前置</span>') +
      "</div>";
  }

  function candidateNotice(label, raw, candidates) {
    if (!candidates || candidates.length === 0) {
      return '<div class="notice">找不到' + label + "「" + esc(raw) + "」，检查一下名称或 ID。</div>";
    }
    return (
      '<div class="notice">' + label + "「" + esc(raw) + "」有多个候选，请选一个：" +
      '<div class="path-chain" style="margin-top:8px">' +
      candidates.slice(0, 10).map(function (c) {
        return '<button type="button" class="path-node" data-fill="' + esc(c.name) + '">' + esc(c.name) + "</button>";
      }).join("") +
      "</div></div>"
    );
  }

  // -------------------------------------------------------------------------
  // 报告导出
  // -------------------------------------------------------------------------

  function buildReport() {
    if (state.selectedId && state.dep.nodeById.has(state.selectedId)) {
      return state.dep.report(state.selectedId);
    }
    var stats = state.dep.stats();
    var lines = [];
    lines.push("# 前置依赖地图分析报告");
    lines.push("");
    lines.push("- 数据：" + (DATA.title || "前置依赖地图") + "（" + (DATA.source && DATA.source.commit ? "commit " + DATA.source.commit : "未记录 commit") + "）");
    lines.push("- 生成时间：" + (DATA.generatedAt || "未知"));
    lines.push("- 规模：" + stats.nodeCount + " 个知识点，" + stats.edgeCount + " 条依赖边");
    lines.push("- 结构：" + stats.subjectCount + " 个学科，最大深度 " + stats.maxDepth + "，环 " + stats.cycleCount + " 个");
    lines.push("- 已标记掌握：" + state.known.size + " 个");
    lines.push("");
    lines.push("## 关键基础节点");
    lines.push("");
    lines.push("| 知识点 | 学科 | 直接影响 | 总影响 |");
    lines.push("| --- | --- | ---: | ---: |");
    state.dep.criticalNodes({ limit: 15 }).forEach(function (c) {
      lines.push("| " + c.name + " | " + subjectName(c.subject) + " | " + c.direct + " | " + c.total + " |");
    });
    lines.push("");
    lines.push("## 数据质量");
    lines.push("");
    lines.push("- 基础节点（无前置）：" + stats.rootCount);
    lines.push("- 末端节点（无后继）：" + stats.leafCount);
    lines.push("- 孤立节点：" + stats.isolatedCount);
    lines.push("- 环：" + stats.cycleCount);
    var issues = DATA.issues || [];
    if (issues.length) {
      lines.push("");
      lines.push("构建期提示：");
      issues.slice(0, 20).forEach(function (i) { lines.push("- [" + i.code + "] " + i.message); });
    }
    return lines.join("\n");
  }

  function exportReport() {
    var text = buildReport();
    var name = state.selectedId
      ? "dep-map-" + state.selectedId.replace(/[^a-z0-9._-]+/gi, "_") + ".md"
      : "dep-map-analysis.md";
    downloadText(name, text);
    copyText(text);
    showToast("已生成 Markdown 报告（下载 + 复制）");
  }

  function copyReport() {
    copyText(buildReport());
    showToast("报告已复制到剪贴板");
  }

  function downloadFile(filename, text, mime) {
    try {
      var blob = new Blob([text], { type: mime || "text/plain;charset=utf-8" });
      var url = URL.createObjectURL(blob);
      var a = document.createElement("a");
      a.href = url; a.download = filename;
      document.body.appendChild(a); a.click();
      setTimeout(function () { URL.revokeObjectURL(url); a.remove(); }, 500);
    } catch (err) {
      showToast("下载失败：" + err.message);
    }
  }

  function downloadText(filename, text) {
    downloadFile(filename, text, "text/markdown;charset=utf-8");
  }

  // -------------------------------------------------------------------------
  // 导入 / 导出
  // -------------------------------------------------------------------------

  /** 导出当前学科为 YAML，字段顺序与 knowledge/*.yaml 源文件一致。 */
  function exportYaml() {
    if (!globalThis.YAML || typeof globalThis.YAML.stringify !== "function") {
      showToast("YAML 组件未加载，无法导出 YAML");
      return;
    }
    var subject = state.subject === "all" ? "" : state.subject;
    var plain = state.store.toPlain(subject);
    var text = globalThis.YAML.stringify(plain, { lineWidth: 0 });
    var name = (subject || "all-subjects") + ".yaml";
    downloadFile(name, text, "text/yaml;charset=utf-8");
    if (subject) {
      showToast("已导出 " + name + "（" + plain.nodes.length + " 节点 / " + plain.edges.length + " 边）");
    } else {
      showToast("已导出全部学科为一个文件；建议切到单学科分别导出，替换 knowledge/<学科>/ 源文件");
    }
  }

  /** 导出完整 dep-map/v1 JSON（带 stats / subjects / labels），可直接给第三方或 AI 用。 */
  function exportJson() {
    var data = state.store.toPublishJSON({
      title: DATA.title || "前置依赖地图",
      commit: DATA.source && DATA.source.commit,
    });
    downloadFile("dep-map.json", JSON.stringify(data, null, 2), "application/json;charset=utf-8");
    showToast("已导出 dep-map.json（" + data.stats.nodeCount + " 节点 / " + data.stats.edgeCount + " 边）");
  }

  function handleImportFile(e) {
    var file = e.target.files && e.target.files[0];
    e.target.value = "";
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function () {
      var text = String(reader.result || "");
      var raw;
      try {
        raw = /\.json$/i.test(file.name) ? JSON.parse(text) : globalThis.YAML.parse(text);
      } catch (err) {
        showToast("解析失败：" + (err && err.message ? err.message : String(err)));
        return;
      }
      var res = state.store.importData(raw, state.subject === "all" ? undefined : state.subject);
      if (!res.ok) { showToast("导入失败：" + res.message); return; }
      state.selectedId = null;
      state.selectedEdge = null;
      state.focusId = null;
      state.subject = "all";
      state.level = "all";
      state.overrides = {};
      saveOverrides();
      renderShell();
      renderMap();
      showToast("已导入 " + res.nodeCount + " 个节点 / " + res.edgeCount + " 条依赖");
    };
    reader.onerror = function () { showToast("读取文件失败"); };
    reader.readAsText(file);
  }

  function discardChanges() {
    if (!state.store.isDirty()) { showToast("当前没有未导出的修改"); return; }
    if (!window.confirm("放弃所有未导出的修改，恢复到初始数据？")) return;
    state.store.reset();
    clearDraft();
    state.selectedId = null;
    state.selectedEdge = null;
    state.focusId = null;
    state.overrides = {};
    saveOverrides();
    state.didInitialFit = false;
    renderShell();
    renderMap();
    showToast("已恢复到初始数据");
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).catch(function () { fallbackCopy(text); });
    } else {
      fallbackCopy(text);
    }
  }

  function fallbackCopy(text) {
    try {
      var ta = document.createElement("textarea");
      ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0";
      document.body.appendChild(ta); ta.select(); document.execCommand("copy"); ta.remove();
    } catch { /* 忽略 */ }
  }

  // -------------------------------------------------------------------------
  // 交互
  // -------------------------------------------------------------------------

  function bindEvents() {
    el.subjectTabs.addEventListener("click", function (e) {
      var btn = e.target.closest("[data-subject]");
      if (!btn) return;
      state.subject = btn.dataset.subject;
      state.focusId = null;
      state.didInitialFit = false;
      writePref(STORAGE.subject, state.subject);
      renderShell();
      renderMap();
      syncHash();
    });

    el.levelFilter.addEventListener("change", function () {
      state.level = el.levelFilter.value;
      state.didInitialFit = false;
      renderMap();
    });

    el.searchInput.addEventListener("input", function () {
      state.query = el.searchInput.value;
      renderList();
      // 有明确命中时，高亮并居中第一个
      if (state.query.trim().length >= 2) {
        var hits = filteredList();
        if (hits.length === 1) selectNode(hits[0].id, { center: true, open: true });
      }
    });

    el.viewSwitch.addEventListener("click", function (e) {
      var btn = e.target.closest("[data-view]");
      if (btn) setView(btn.dataset.view, true);
    });

    el.nodeList.addEventListener("click", function (e) {
      var item = e.target.closest("[data-id]");
      if (item) selectNode(item.dataset.id, { center: true, open: true });
    });

    el.detailPanel.addEventListener("click", function (e) {
      var goto = e.target.closest("[data-goto]");
      if (goto) { selectNode(goto.dataset.goto, { center: true, open: true }); return; }
      var action = e.target.closest("[data-action]");
      if (!action) return;
      var act = action.dataset.action;
      if (act === "close-detail") {
        state.selectedId = null;
        state.selectedEdge = null;
        renderDetail(); renderMap(); syncHash();
      }
      else if (act === "toggle-known") { toggleKnown(state.selectedId); }
      else if (act === "focus") { toggleFocus(state.selectedId); }
      else if (act === "copy-report") { copyReport(); }
      else if (act === "delete-node") { deleteSelectedNode(state.selectedId); }
      else if (act === "duplicate-node") {
        var dup = state.store.duplicateNode(state.selectedId);
        if (dup.ok) {
          state.selectedId = dup.node.id;
          showToast("已复制为 " + dup.node.id);
          requestAnimationFrame(function () { centerOnNode(dup.node.id); });
        }
      }
      else if (act === "add-dep") { addDependencyFromForm(); }
      else if (act === "delete-edge" && state.selectedEdge) {
        if (!window.confirm("删除这条依赖？")) return;
        var delres = state.store.deleteEdge(state.selectedEdge.from, state.selectedEdge.to);
        if (delres.ok) { state.selectedEdge = null; showToast("已删除依赖"); }
      }
    });

    // 编辑表单：change（失焦/回车）才提交，避免每次按键重建 SVG 丢焦点
    el.detailPanel.addEventListener("change", function (e) {
      if (e.target.id === "edgeTypeSelect" && state.selectedEdge) {
        var eres = state.store.updateEdge(state.selectedEdge.from, state.selectedEdge.to, { type: e.target.value });
        showToast(eres.ok ? "已切换依赖类型" : "修改失败");
        return;
      }
      var field = e.target.closest("[data-edit]");
      if (!field || !state.selectedId) return;
      var patch = {};
      patch[field.getAttribute("data-edit")] = field.value;
      var res = state.store.updateNode(state.selectedId, patch);
      if (res.ok) showToast("已保存");
    });

    el.analysisPanel.addEventListener("click", function (e) {
      var goto = e.target.closest("[data-goto]");
      if (goto) { selectNode(goto.dataset.goto, { center: true, open: true }); return; }
      var fill = e.target.closest("[data-fill]");
      if (fill) {
        var from = document.getElementById("pathFrom");
        var to = document.getElementById("pathTo");
        if (from && !from.value) from.value = fill.dataset.fill;
        else if (to) to.value = fill.dataset.fill;
        runPathQuery();
        return;
      }
      var action = e.target.closest("[data-action]");
      if (action && action.dataset.action === "copy-report") copyReport();
    });

    el.btnExport.addEventListener("click", exportReport);
    el.btnResetFilters.addEventListener("click", function () {
      state.subject = "all";
      state.level = "all";
      state.query = "";
      state.focusId = null;
      el.searchInput.value = "";
      el.levelFilter.value = "all";
      state.didInitialFit = false;
      renderShell();
      renderMap();
      syncHash();
    });

    el.btnZoomIn.addEventListener("click", function () { zoomCenter(1.25); });
    el.btnZoomOut.addEventListener("click", function () { zoomCenter(0.8); });
    el.btnZoomReset.addEventListener("click", fitView);
    el.btnFocus.addEventListener("click", function () { toggleFocus(state.focusId); });
    el.btnToggleDetail.addEventListener("click", function () { setDetailCollapsed(!state.detailCollapsed); });

    // ---- 编辑条 ----
    el.btnEditMode.addEventListener("click", function () { setMode("edit"); });
    el.btnExitEdit.addEventListener("click", function () { setMode("view"); });
    el.btnNewNode.addEventListener("click", insertNode);
    el.btnUndo.addEventListener("click", function () {
      if (state.store.undo()) showToast("已撤销");
    });
    el.btnRedo.addEventListener("click", function () {
      if (state.store.redo()) showToast("已重做");
    });
    el.btnImport.addEventListener("click", function () { el.importInput.click(); });
    el.importInput.addEventListener("change", handleImportFile);
    el.btnExportYaml.addEventListener("click", exportYaml);
    el.btnExportJson.addEventListener("click", exportJson);
    el.btnDiscard.addEventListener("click", discardChanges);

    // ---- 画布左上操作条 ----
    el.canvasActions.addEventListener("click", function (e) {
      var btn = e.target.closest("[data-action]");
      if (!btn) return;
      var act = btn.getAttribute("data-action");
      if (act === "focus" && state.selectedId) toggleFocus(state.selectedId);
      else if (act === "unfocus") toggleFocus(null);
      else if (act === "delete" && state.selectedId) deleteSelectedNode(state.selectedId);
    });

    // ---- 右键菜单 ----
    el.ctxMenu.addEventListener("click", function (e) {
      var btn = e.target.closest("[data-cmd]");
      if (!btn) return;
      var handler = state.ctxHandler;
      closeCtxMenu();
      if (handler) handler(btn.getAttribute("data-cmd"));
    });
    document.addEventListener("click", function (e) {
      if (el.ctxMenu && !el.ctxMenu.hidden && !e.target.closest("#ctxMenu")) closeCtxMenu();
    });
    window.addEventListener("resize", closeCtxMenu);

    bindCanvas();
    bindKeyboard();

    // 浏览器前进/后退或手动改 hash：重新解析并渲染（syncHash 用 replaceState，不会自触发）
    window.addEventListener("hashchange", function () {
      var before = state.selectedId;
      var beforeSubject = state.subject;
      state.selectedId = null;
      parseHash();
      if (state.subject !== beforeSubject) {
        state.focusId = null;
        state.didInitialFit = false;
        renderShell();
      }
      if (state.selectedId !== before) {
        renderDetail();
        renderMap();
        if (state.selectedId) requestAnimationFrame(function () { centerOnNode(state.selectedId); });
      }
    });
  }

  function bindCanvas() {
    var svg = el.svg;
    var nodeDrag = null;
    var linkDrag = null;

    function toWorld(clientX, clientY) {
      var r = el.canvasWrap.getBoundingClientRect();
      return {
        x: (clientX - r.left - state.transform.x) / state.transform.k,
        y: (clientY - r.top - state.transform.y) / state.transform.k,
      };
    }

    svg.addEventListener("click", function (e) {
      if (state.justDragged || state.justTappedNode) return;
      var edgeEl = e.target.closest(".edge");
      if (edgeEl) {
        state.selectedEdge = {
          from: edgeEl.getAttribute("data-from"),
          to: edgeEl.getAttribute("data-to"),
        };
        state.selectedId = null;
        renderDetail();
        applyHighlight();
        renderCanvasActions();
        return;
      }
      var g = e.target.closest(".node");
      if (g) { selectNode(g.getAttribute("data-id"), { center: false, open: true }); return; }
      if (e.target === svg || e.target.id === "viewport" || (e.target.parentNode && e.target.parentNode.id === "edges")) {
        state.selectedId = null;
        state.selectedEdge = null;
        renderDetail();
        renderMap();
        syncHash();
      }
    });

    svg.addEventListener("mouseover", function (e) {
      var g = e.target.closest(".node");
      var id = g ? g.getAttribute("data-id") : null;
      if (id !== state.hoverId) {
        state.hoverId = id;
        if (!state.selectedId && !state.selectedEdge) applyHighlight();
      }
    });
    svg.addEventListener("mouseleave", function () {
      state.hoverId = null;
      if (!state.selectedId && !state.selectedEdge) applyHighlight();
    });

    svg.addEventListener("keydown", function (e) {
      var g = e.target.closest && e.target.closest(".node");
      if (!g) return;
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        selectNode(g.getAttribute("data-id"), { center: false, open: true });
      }
    });

    // 右键菜单：节点 / 边 / 空白
    el.canvasWrap.addEventListener("contextmenu", function (e) {
      e.preventDefault();
      var nodeEl = e.target.closest(".node");
      if (nodeEl) { showNodeMenu(e.clientX, e.clientY, nodeEl.getAttribute("data-id")); return; }
      var edgeEl = e.target.closest(".edge");
      if (edgeEl) {
        showEdgeMenu(e.clientX, e.clientY, edgeEl.getAttribute("data-from"), edgeEl.getAttribute("data-to"));
        return;
      }
      showCanvasMenu(e.clientX, e.clientY);
    });

    el.canvasWrap.addEventListener("pointerdown", function (e) {
      if (e.button !== 0) return;
      // 画布上的浮动按钮（聚焦/退出/删除）不能触发画布平移，否则 pointer capture
      // 会把随后的 click 目标改成 canvasWrap，按钮点不动。
      if (e.target.closest(".canvas-actions")) return;
      closeCtxMenu();

      // 1) 锚点拖拽建边（仅编辑模式）
      var anchor = e.target.closest(".node-anchor");
      if (anchor && state.mode === "edit") {
        var fromId = anchor.closest(".node").getAttribute("data-id");
        var p0 = state.layout && state.layout.pos.get(fromId);
        if (!p0) return;
        linkDrag = { from: fromId };
        state.linkDraft = { from: fromId, x: p0.x + NODE_W + 4, y: p0.y + NODE_H / 2, tx: p0.x + NODE_W + 4, ty: p0.y + NODE_H / 2 };
        drawLinkDraft();
        if (el.canvasWrap.setPointerCapture) el.canvasWrap.setPointerCapture(e.pointerId);
        e.preventDefault();
        return;
      }

      // 2) 拖动节点（两种模式都允许，位置只存本地，不进数据）
      var nodeEl = e.target.closest(".node");
      if (nodeEl) {
        var id = nodeEl.getAttribute("data-id");
        var p = state.layout && state.layout.pos.get(id);
        if (!p) return;

        // 双击检测放在 pointerdown：click/dblclick 会被 pointer capture 与
        // 「选中后重建 SVG」打断，pointerdown 的 id + 时间差最可靠。
        // Alt+拖拽：复制一个新节点并直接拖走（对齐原编辑器）
        if (e.altKey && state.mode === "edit") {
          var dup = state.store.duplicateNode(id);
          if (dup.ok) {
            state.selectedId = dup.node.id;
            renderMap();
            showToast("已复制为 " + dup.node.id + "，拖动调整位置");
            var dupPos = state.layout && state.layout.pos.get(dup.node.id);
            if (dupPos) {
              nodeDrag = { id: dup.node.id, sx: e.clientX, sy: e.clientY, ox: dupPos.x, oy: dupPos.y, moved: false };
              if (el.canvasWrap.setPointerCapture) el.canvasWrap.setPointerCapture(e.pointerId);
            }
            e.preventDefault();
            return;
          }
        }

        var now = Date.now();
        if (lastNodeTap.id === id && now - lastNodeTap.time < 380) {
          lastNodeTap = { id: null, time: 0 };
          state.justTappedNode = true;
          setTimeout(function () { state.justTappedNode = false; }, 0);
          if (state.mode === "edit") startInlineEdit(id);
          else toggleFocus(id);
          e.preventDefault();
          return;
        }
        lastNodeTap = { id: id, time: now };

        nodeDrag = { id: id, sx: e.clientX, sy: e.clientY, ox: p.x, oy: p.y, moved: false };
        if (el.canvasWrap.setPointerCapture) el.canvasWrap.setPointerCapture(e.pointerId);
        return;
      }

      if (e.target.closest(".edge")) return;

      // 3) 空白拖拽平移
      drag = { x: e.clientX, y: e.clientY, ox: state.transform.x, oy: state.transform.y, moved: false };
      el.canvasWrap.classList.add("dragging");
      if (el.canvasWrap.setPointerCapture) el.canvasWrap.setPointerCapture(e.pointerId);
    });

    el.canvasWrap.addEventListener("pointermove", function (e) {
      if (linkDrag) {
        var w = toWorld(e.clientX, e.clientY);
        state.linkDraft.tx = w.x;
        state.linkDraft.ty = w.y;
        drawLinkDraft();
        highlightLinkTarget(e.clientX, e.clientY);
        return;
      }
      if (nodeDrag) {
        var dx = (e.clientX - nodeDrag.sx) / state.transform.k;
        var dy = (e.clientY - nodeDrag.sy) / state.transform.k;
        if (!nodeDrag.moved && Math.abs(dx) + Math.abs(dy) < 4) return;
        nodeDrag.moved = true;
        var np = { x: Math.max(0, nodeDrag.ox + dx), y: Math.max(0, nodeDrag.oy + dy) };
        state.overrides[nodeDrag.id] = np;
        state.layout.pos.set(nodeDrag.id, np);
        updateNodeGeometry(nodeDrag.id);
        return;
      }
      if (!drag) return;
      if (Math.abs(e.clientX - drag.x) + Math.abs(e.clientY - drag.y) > 3) drag.moved = true;
      state.transform.x = drag.ox + (e.clientX - drag.x);
      state.transform.y = drag.oy + (e.clientY - drag.y);
      applyTransform();
    });

    el.canvasWrap.addEventListener("pointerup", function (e) {
      if (linkDrag) { finishLinkDrag(e, linkDrag.from); linkDrag = null; return; }
      if (nodeDrag) {
        var moved = nodeDrag.moved;
        var movedId = nodeDrag.id;
        nodeDrag = null;
        if (!moved) {
          // pointer capture 会把 click 的 target 改成 canvasWrap，不能等 click 事件，
          // 这里直接完成「点击选中」，并抑制随后的空白点击逻辑。
          state.justTappedNode = true;
          setTimeout(function () { state.justTappedNode = false; }, 0);
          selectNode(movedId, { center: false, open: true });
          return;
        }
        if (moved) {
          saveOverrides();
          // 拖动也应选中该节点，但不重建画布（否则会打断刚落下的位置）
          state.selectedId = movedId;
          state.selectedEdge = null;
          renderDetail();
          applyHighlight();
          renderCanvasActions();
          syncHash();
          state.justDragged = true;
          setTimeout(function () { state.justDragged = false; }, 0);
        }
        return;
      }
      if (drag && drag.moved) {
        state.justDragged = true;
        setTimeout(function () { state.justDragged = false; }, 0);
      }
      drag = null;
      el.canvasWrap.classList.remove("dragging");
    });
    el.canvasWrap.addEventListener("pointercancel", function () {
      cancelLinkDrag();
      nodeDrag = null;
      drag = null;
      el.canvasWrap.classList.remove("dragging");
    });
    // 空白点击：pointer capture 会把 click 的 target 变成 canvasWrap，
    // 所以不能只靠 svg 的 click 判断「点到了空白」。
    el.canvasWrap.addEventListener("click", function (e) {
      if (state.justDragged || state.justTappedNode) return;
      if (e.target.closest(".canvas-actions")) return;
      if (e.target.closest(".node") || e.target.closest(".edge")) return;
      if (!state.selectedId && !state.selectedEdge) return;
      state.selectedId = null;
      state.selectedEdge = null;
      renderDetail();
      renderMap();
      syncHash();
    });

    el.canvasWrap.addEventListener("wheel", function (e) {
      e.preventDefault();
      var factor = e.deltaY < 0 ? 1.12 : 0.89;
      zoomAt(e.clientX, e.clientY, factor);
    }, { passive: false });
  }

  /** 拖动节点时只更新它自己和相连的边，避免整图重建导致卡顿。 */
  function updateNodeGeometry(id) {
    var p = state.layout && state.layout.pos.get(id);
    if (!p) return;
    var g = el.svg.querySelector('.node[data-id="' + id + '"]');
    if (g) g.setAttribute("transform", "translate(" + p.x + "," + p.y + ")");
    var paths = el.svg.querySelectorAll('.edge[data-from="' + id + '"], .edge[data-to="' + id + '"]');
    Array.prototype.forEach.call(paths, function (path) {
      var a = state.layout.pos.get(path.getAttribute("data-from"));
      var b = state.layout.pos.get(path.getAttribute("data-to"));
      if (a && b) path.setAttribute("d", edgePath(a, b));
    });
  }

  function drawLinkDraft() {
    var draft = state.linkDraft;
    if (!draft) return;
    var path = el.svg.querySelector("#linkDraft");
    if (!path) {
      path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      path.setAttribute("id", "linkDraft");
      path.setAttribute("class", "link-draft");
      var viewport = el.svg.querySelector("#viewport");
      (viewport || el.svg).appendChild(path);
    }
    path.setAttribute("d", "M" + draft.x + "," + draft.y + " L" + draft.tx + "," + draft.ty);
  }

  function highlightLinkTarget(clientX, clientY) {
    var hit = document.elementFromPoint(clientX, clientY);
    var nodeEl = hit && hit.closest ? hit.closest(".node") : null;
    Array.prototype.forEach.call(el.svg.querySelectorAll(".node.is-link-target"), function (g) {
      g.classList.remove("is-link-target");
    });
    if (nodeEl && nodeEl.getAttribute("data-id") !== (state.linkDraft && state.linkDraft.from)) {
      nodeEl.classList.add("is-link-target");
    }
  }

  function cancelLinkDrag() {
    state.linkDraft = null;
    var path = el.svg.querySelector("#linkDraft");
    if (path) path.remove();
    Array.prototype.forEach.call(el.svg.querySelectorAll(".node.is-link-target"), function (g) {
      g.classList.remove("is-link-target");
    });
  }

  function finishLinkDrag(e, from) {
    var hit = document.elementFromPoint(e.clientX, e.clientY);
    var nodeEl = hit && hit.closest ? hit.closest(".node") : null;
    var to = nodeEl ? nodeEl.getAttribute("data-id") : null;
    cancelLinkDrag();
    if (!to || to === from) return;
    var res = state.store.addEdge(from, to, "required");
    if (res.ok) {
      showToast("已建立依赖：" + nameOf(from) + " → " + nameOf(to));
      state.selectedEdge = { from: from, to: to };
      renderMap();
      renderDetail();
    } else {
      showToast(res.message || "无法建立这条依赖");
    }
  }

  // -------------------------------------------------------------------------
  // 右键菜单 / 内联改名
  // -------------------------------------------------------------------------

  function showMenu(x, y, items, handler) {
    el.ctxMenu.innerHTML = items.map(function (it) {
      if (it.type === "sep") return '<div class="ctx-sep"></div>';
      if (it.type === "title") return '<div class="ctx-title">' + esc(it.label) + "</div>";
      return (
        '<button type="button" class="ctx-item' + (it.danger ? " danger" : "") + '" data-cmd="' + esc(it.cmd) + '">' +
        "<span>" + esc(it.label) + "</span>" +
        (it.kbd ? '<span class="kbd">' + esc(it.kbd) + "</span>" : "") +
        "</button>"
      );
    }).join("");
    el.ctxMenu.hidden = false;
    var rect = el.ctxMenu.getBoundingClientRect();
    var left = Math.max(6, Math.min(x, window.innerWidth - rect.width - 8));
    var top = Math.max(6, Math.min(y, window.innerHeight - rect.height - 8));
    el.ctxMenu.style.left = left + "px";
    el.ctxMenu.style.top = top + "px";
    state.ctxHandler = handler;
  }

  function closeCtxMenu() {
    if (!el.ctxMenu) return;
    el.ctxMenu.hidden = true;
    state.ctxHandler = null;
  }

  function showNodeMenu(x, y, id) {
    var n = state.dep.nodeById.get(id);
    if (!n) return;
    state.selectedId = id;
    state.selectedEdge = null;
    renderDetail();
    applyHighlight();
    renderCanvasActions();
    var focused = state.focusId === id;
    var known = state.known.has(id);
    var items = [
      { cmd: "focus", label: focused ? "退出聚焦" : "聚焦上下游（只看它相关）", kbd: "F" },
      { cmd: "center", label: "居中显示" },
      { cmd: "toggle-known", label: known ? "取消「已掌握」" : "标记为「已掌握」" },
    ];
    if (state.mode === "edit") {
      items.push({ type: "sep" });
      items.push({ type: "title", label: "节点类型" });
      ["concept", "skill", "experience"].forEach(function (t) {
        items.push({
          cmd: "type:" + t,
          label: (n.type === t ? "✓ " : "　") + Core.labelOf(Core.NODE_TYPE_LABELS, t),
        });
      });
      items.push({ type: "sep" });
      items.push({ cmd: "rename", label: "重命名", kbd: "F2" });
      items.push({ cmd: "duplicate", label: "复制节点" });
      items.push({ cmd: "delete-node", label: "删除节点", kbd: "Del", danger: true });
    } else {
      items.push({ type: "sep" });
      items.push({ cmd: "copy-report", label: "复制节点报告" });
    }
    showMenu(x, y, items, function (cmd) { runNodeCommand(cmd, id); });
  }

  function runNodeCommand(cmd, id) {
    if (cmd === "focus") { toggleFocus(id); return; }
    if (cmd === "center") { centerOnNode(id); return; }
    if (cmd === "toggle-known") { toggleKnown(id); return; }
    if (cmd === "copy-report") { copyText(state.dep.report(id)); showToast("节点报告已复制"); return; }
    if (cmd.indexOf("type:") === 0) {
      var t = cmd.slice(5);
      var res = state.store.updateNode(id, { type: t });
      showToast(res.ok ? "已改为「" + Core.labelOf(Core.NODE_TYPE_LABELS, t) + "」" : "修改失败");
      return;
    }
    if (cmd === "rename") { startInlineEdit(id); return; }
    if (cmd === "duplicate") {
      var r = state.store.duplicateNode(id);
      if (r.ok) { state.selectedId = r.node.id; showToast("已复制为 " + r.node.id); requestAnimationFrame(function () { centerOnNode(r.node.id); }); }
      return;
    }
    if (cmd === "delete-node") { deleteSelectedNode(id); }
  }

  function showEdgeMenu(x, y, from, to) {
    state.selectedEdge = { from: from, to: to };
    state.selectedId = null;
    renderDetail();
    applyHighlight();
    renderCanvasActions();
    var edge = state.dep.edges.find(function (e) { return e.from === from && e.to === to; });
    var type = edge ? edge.type : "required";
    var items = [
      { type: "title", label: nameOf(from) + " → " + nameOf(to) },
      { cmd: "goto-from", label: "查看前置：" + truncate(nameOf(from), 12) },
      { cmd: "goto-to", label: "查看目标：" + truncate(nameOf(to), 12) },
    ];
    if (state.mode === "edit") {
      items.push({ type: "sep" });
      items.push({ cmd: "edge:required", label: (type === "required" ? "✓ " : "　") + "必需前置" });
      items.push({ cmd: "edge:helpful", label: (type === "helpful" ? "✓ " : "　") + "建议一起学" });
      items.push({ type: "sep" });
      items.push({ cmd: "delete-edge", label: "删除这条依赖", kbd: "Del", danger: true });
    }
    showMenu(x, y, items, function (cmd) {
      if (cmd === "goto-from") { selectNode(from, { center: true, open: true }); return; }
      if (cmd === "goto-to") { selectNode(to, { center: true, open: true }); return; }
      if (cmd.indexOf("edge:") === 0) {
        var res = state.store.updateEdge(from, to, { type: cmd.slice(5) });
        showToast(res.ok ? "已切换依赖类型" : "修改失败");
        return;
      }
      if (cmd === "delete-edge") {
        var del = state.store.deleteEdge(from, to);
        if (del.ok) { state.selectedEdge = null; showToast("已删除依赖"); }
      }
    });
  }

  function showCanvasMenu(x, y) {
    var items = [];
    if (state.mode === "edit") {
      items.push({ cmd: "new-node", label: "新建知识点", kbd: "Ins" });
      items.push({ type: "sep" });
    }
    items.push({ cmd: "fit", label: "适应窗口" });
    items.push({ cmd: "export-md", label: "导出分析报告" });
    showMenu(x, y, items, function (cmd) {
      if (cmd === "new-node") insertNode();
      else if (cmd === "fit") fitView();
      else if (cmd === "export-md") exportReport();
    });
  }

  function deleteSelectedNode(id) {
    var n = state.dep.nodeById.get(id);
    if (!n) return;
    var degree = state.dep.directPrerequisites(id).length + state.dep.directDependents(id).length;
    var msg = degree > 0
      ? "删除「" + n.name + "」会同时删除与它相连的 " + degree + " 条依赖，确定吗？"
      : "删除「" + n.name + "」？";
    if (!window.confirm(msg)) return;
    var res = state.store.deleteNode(id);
    if (res.ok) {
      state.selectedId = null;
      state.selectedEdge = null;
      showToast("已删除节点" + (res.removedEdges ? "，连带 " + res.removedEdges + " 条依赖" : ""));
    }
  }

  function startInlineEdit(id) {
    var p = state.layout && state.layout.pos.get(id);
    var n = state.dep.nodeById.get(id);
    if (!p || !n) return;
    var r = el.canvasWrap.getBoundingClientRect();
    var k = state.transform.k;
    var left = r.left + state.transform.x + p.x * k + 8;
    var top = r.top + state.transform.y + p.y * k + 6;
    el.inlineEditor.innerHTML = '<input type="text" spellcheck="false" />';
    el.inlineEditor.hidden = false;
    el.inlineEditor.style.left = left + "px";
    el.inlineEditor.style.top = top + "px";
    el.inlineEditor.style.width = Math.max(140, NODE_W * k - 16) + "px";
    var input = el.inlineEditor.querySelector("input");
    input.value = n.name;
    input.focus();
    input.select();
    var done = false;
    function commit(save) {
      if (done) return;
      done = true;
      var value = input.value.trim();
      cancelInlineEdit();
      if (save && value && value !== n.name) {
        state.store.updateNode(id, { name: value });
        showToast("已重命名");
      }
    }
    input.addEventListener("keydown", function (e) {
      if (e.key === "Enter") { e.preventDefault(); commit(true); }
      else if (e.key === "Escape") { e.preventDefault(); commit(false); }
      e.stopPropagation();
    });
    input.addEventListener("blur", function () { commit(true); });
  }

  function cancelInlineEdit() {
    if (!el.inlineEditor) return;
    el.inlineEditor.hidden = true;
    el.inlineEditor.innerHTML = "";
  }

  function insertNode() {
    if (state.mode !== "edit") return;
    var subject = state.subject !== "all"
      ? state.subject
      : (state.selectedId && state.dep.nodeById.get(state.selectedId)
          ? state.dep.nodeById.get(state.selectedId).subject
          : (DATA.subjects && DATA.subjects[0] ? DATA.subjects[0].id : "custom"));
    var id = state.store.uniqueId("new-node");
    var res = state.store.addNode({ id: id, name: "新知识点", type: "concept", subject: subject, level: "unknown" });
    if (!res.ok) { showToast(res.message); return; }
    state.selectedId = id;
    state.focusId = null;
    renderMap();
    requestAnimationFrame(function () { centerOnNode(id); startInlineEdit(id); });
    showToast("已新建知识点，直接输入名称");
  }

  function bindKeyboard() {
    document.addEventListener("keydown", function (e) {
      var tag = (e.target.tagName || "").toLowerCase();
      var editing = tag === "input" || tag === "textarea" || tag === "select" || e.target.isContentEditable;
      var mod = e.ctrlKey || e.metaKey;

      if (mod && (e.key === "s" || e.key === "S")) {
        if (state.mode === "edit") {
          e.preventDefault();
          exportYaml();
        }
        return;
      }
      if (mod && (e.key === "z" || e.key === "Z") && !e.shiftKey) {
        if (editing) return;
        if (state.store.undo()) { e.preventDefault(); showToast("已撤销"); }
        return;
      }
      if ((mod && (e.key === "y" || e.key === "Y")) || (mod && e.shiftKey && (e.key === "z" || e.key === "Z"))) {
        if (editing) return;
        if (state.store.redo()) { e.preventDefault(); showToast("已重做"); }
        return;
      }
      if (mod && (e.key === "c" || e.key === "C")) {
        if (editing || !state.selectedId) return;
        var n = state.dep.nodeById.get(state.selectedId);
        if (n) { nodeClipboard = { node: n, pos: state.layout && state.layout.pos.get(n.id) }; e.preventDefault(); }
        return;
      }
      if (mod && (e.key === "v" || e.key === "V")) {
        if (editing || !nodeClipboard || state.mode !== "edit") return;
        e.preventDefault();
        pasteNode();
        return;
      }

      if (e.key === "/" && !editing) {
        e.preventDefault();
        el.searchInput.focus();
        el.searchInput.select();
        return;
      }
      if (e.key === "Escape") {
        if (el.ctxMenu && !el.ctxMenu.hidden) { closeCtxMenu(); return; }
        if (el.inlineEditor && !el.inlineEditor.hidden) { cancelInlineEdit(); return; }
        if (editing) { e.target.blur(); return; }
        if (state.selectedEdge) { state.selectedEdge = null; renderDetail(); applyHighlight(); renderCanvasActions(); return; }
        if (state.focusId) { toggleFocus(null); return; }
        if (state.selectedId) {
          state.selectedId = null;
          renderDetail(); renderMap(); syncHash();
        }
        return;
      }
      if (e.key === "f" && !editing && state.selectedId) { toggleFocus(state.selectedId); return; }
      if (e.key === "F2" && !editing && state.selectedId && state.mode === "edit") {
        e.preventDefault();
        startInlineEdit(state.selectedId);
        return;
      }
      if (e.key === "Insert" && !editing && state.mode === "edit") {
        e.preventDefault();
        insertNode();
        return;
      }
      if ((e.key === "Delete" || e.key === "Backspace") && !editing && state.mode === "edit") {
        if (state.selectedEdge) {
          e.preventDefault();
          var ef = state.selectedEdge.from;
          var et = state.selectedEdge.to;
          if (state.store.deleteEdge(ef, et).ok) {
            state.selectedEdge = null;
            showToast("已删除依赖");
          }
          return;
        }
        if (state.selectedId) {
          e.preventDefault();
          deleteSelectedNode(state.selectedId);
        }
      }
    });
  }

  function pasteNode() {
    if (!nodeClipboard) return;
    var res = state.store.duplicateNode(nodeClipboard.node.id);
    if (!res.ok) return;
    var src = nodeClipboard.pos;
    if (src) {
      state.overrides[res.node.id] = { x: src.x + 48, y: src.y + 48 };
      saveOverrides();
    }
    state.selectedId = res.node.id;
    renderMap();
    requestAnimationFrame(function () { centerOnNode(res.node.id); });
    showToast("已粘贴为 " + res.node.id);
  }

  function zoomCenter(factor) {
    var rect = el.canvasWrap.getBoundingClientRect();
    zoomAt(rect.left + rect.width / 2, rect.top + rect.height / 2, factor);
  }

  function selectNode(id, opts) {
    if (!id || !state.dep.nodeById.has(id)) return;
    state.selectedId = id;
    // 从分析视图点节点：先切回地图，才能定位与高亮
    if (state.view === "analysis") setView("map", false);
    renderDetail();
    renderMap();
    if (opts && opts.center) {
      requestAnimationFrame(function () { centerOnNode(id); });
    }
    if (opts && opts.open) el.detailPanel.classList.add("open");
    syncHash();
  }

  function toggleFocus(id) {
    var wasFocused = state.focusId;
    if (!id) {
      state.focusId = null;
    } else {
      state.focusId = state.focusId === id ? null : id;
      if (state.focusId) state.selectedId = id;
    }
    if (!wasFocused && state.focusId) {
      // 记住聚焦前的视图，退出时原样还回去（聚焦会重排闭包，不能沿用旧坐标）
      state.focusViewBefore = { x: state.transform.x, y: state.transform.y, k: state.transform.k };
    }
    renderMap();
    renderDetail();
    renderFocusChip();
    if (!state.focusId) state.lastRenderedFocusId = null;
    if (wasFocused && !state.focusId && state.focusViewBefore) {
      var restore = state.focusViewBefore;
      state.focusViewBefore = null;
      requestAnimationFrame(function () {
        state.transform = restore;
        applyTransform();
      });
    }
  }

  function renderFocusChip() {
    if (state.focusId) {
      el.btnFocus.hidden = false;
      el.btnFocus.textContent = "聚焦：" + truncate(nameOf(state.focusId), 14) + " ×";
    } else {
      el.btnFocus.hidden = true;
    }
  }

  function toggleKnown(id) {
    if (!id) return;
    if (state.known.has(id)) state.known.delete(id);
    else state.known.add(id);
    saveKnown();
    state.layoutKey = ""; // 强制重建 SVG，让「已掌握」对勾与描边立即生效
    renderDetail();
    renderMap();
    showToast(state.known.has(id) ? "已标记为掌握：" + nameOf(id) : "已取消掌握标记：" + nameOf(id));
  }

  // -------------------------------------------------------------------------
  // 工具
  // -------------------------------------------------------------------------

  function nameOf(id) {
    var n = state.dep.nodeById.get(id);
    return n ? n.name : id;
  }

  function subjectName(id) {
    var s = (DATA.subjects || []).find(function (x) { return x.id === id; });
    return s ? s.name : (id || "未标注");
  }

  function formatDate(iso) {
    if (!iso) return "";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    var pad = function (x) { return String(x).padStart(2, "0"); };
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes());
  }

  function fitName(name, maxWidth) {
    var width = 0;
    var out = "";
    var text = String(name || "");
    for (var i = 0; i < text.length; i++) {
      var ch = text[i];
      var w = /[\u3000-\u9fff\uff00-\uffef]/.test(ch) ? 13 : 7.4;
      if (width + w > maxWidth) return out + "…";
      out += ch;
      width += w;
    }
    return out;
  }

  function truncate(text, len) {
    var s = String(text || "");
    return s.length > len ? s.slice(0, len - 1) + "…" : s;
  }

  function esc(text) {
    return String(text === undefined || text === null ? "" : text)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function showToast(message) {
    if (toastTimer) clearTimeout(toastTimer);
    el.toast.textContent = message;
    el.toast.classList.add("show");
    toastTimer = setTimeout(function () { el.toast.classList.remove("show"); }, 2600);
  }

  function showEmpty(title, body) {
    el.emptyState.hidden = false;
    el.emptyState.innerHTML = "<div><strong>" + esc(title) + "</strong>" + body + "</div>";
  }
  function hideEmpty() { el.emptyState.hidden = true; }

  function showFatal(title, body) {
    document.body.innerHTML =
      '<div style="max-width:620px;margin:14vh auto;padding:0 24px;font-family:system-ui,sans-serif">' +
      '<h1 style="font-size:20px;margin-bottom:10px">' + title + "</h1>" +
      '<p style="color:#5b6779;line-height:1.8">' + body + "</p></div>";
  }

  function renderAll() {
    renderShell();
    if (state.view === "analysis") {
      renderAnalysis();
    } else {
      renderMap();
    }
    if (state.selectedId) {
      // 首次带 hash 打开：等布局完成后把节点居中
      requestAnimationFrame(function () {
        centerOnNode(state.selectedId);
        renderDetail();
      });
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start);
  } else {
    start();
  }
})();
