/**
 * graph-store.js — 前置依赖地图的可编辑数据层（零依赖，浏览器 / Node 通用）。
 *
 * 职责边界：
 *   - 只管理 { version, nodes, edges } 与撤销栈，不碰 DOM、不碰 localStorage。
 *   - 每次变更后重建 DepMapCore 索引，保证查询与界面始终看到同一份数据。
 *   - 校验（重复 id / 悬空边 / 自环 / 环 / 缺字段）在变更时就拦，导出前再全量校验一次。
 *
 * UMD：浏览器挂 globalThis.DepMapStore，Node 用 require()。
 */
(function (root, factory) {
  "use strict";
  if (typeof module === "object" && module.exports) {
    module.exports = factory(require("./depmap-core.js"));
  } else {
    root.DepMapStore = factory(root.DepMapCore);
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function (Core) {
  "use strict";

  // New IDs follow the repository's lowercase, hyphen-separated node-id rule.
  // Imported knowledge IDs keep their existing namespace format unchanged.
  var NODE_ID_RE = /^[a-z]+(-[a-z]+)*$/;
  var NODE_TYPES = ["concept", "skill", "experience"];
  var EDGE_TYPES = ["required", "helpful"];
  var MAX_HISTORY = 60;

  function clone(v) {
    return JSON.parse(JSON.stringify(v));
  }

  function normalizeNode(raw, fallbackSubject) {
    if (!raw || typeof raw.id !== "string" || !raw.id.trim()) return null;
    return {
      id: raw.id.trim(),
      name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : raw.id.trim(),
      type: NODE_TYPES.indexOf(raw.type) >= 0 ? raw.type : "concept",
      subject: typeof raw.subject === "string" && raw.subject ? raw.subject : fallbackSubject || "custom",
      level: typeof raw.level === "string" && raw.level ? raw.level : "unknown",
      description: typeof raw.description === "string" ? raw.description : "",
    };
  }

  function normalizeEdge(raw) {
    if (!raw || typeof raw.from !== "string" || typeof raw.to !== "string") return null;
    if (!raw.from.trim() || !raw.to.trim()) return null;
    return {
      from: raw.from.trim(),
      to: raw.to.trim(),
      type: EDGE_TYPES.indexOf(raw.type) >= 0 ? raw.type : "required",
      required_level: typeof raw.required_level === "string" && raw.required_level ? raw.required_level : null,
    };
  }

  /** 生成不与现有 id 冲突的新 id。 */
  function alphabeticSuffix(index) {
    var suffix = "";
    var value = index;
    do {
      suffix = String.fromCharCode(97 + (value % 26)) + suffix;
      value = Math.floor(value / 26) - 1;
    } while (value >= 0);
    return suffix;
  }

  function uniqueId(base, taken) {
    var stem = String(base || "new-node")
      .toLowerCase()
      .replace(/[^a-z]+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-+|-+$/g, "") || "new-node";
    if (!taken.has(stem)) return stem;
    var i = 0;
    var candidate;
    do {
      candidate = stem + "-" + alphabeticSuffix(i);
      i++;
    } while (taken.has(candidate));
    return candidate;
  }

  function createStore(options) {
    var opts = options || {};
    var graph = {
      version: Number(opts.version) || 1,
      nodes: [],
      edges: [],
    };
    var dep = null;
    var baseline = "";
    var past = [];
    var future = [];
    var listeners = [];
    var revision = 0;

    function rebuild() {
      dep = Core.createDepMap({
        schema: Core.SCHEMA,
        title: opts.title || "",
        subjects: opts.subjects || [],
        nodes: graph.nodes,
        edges: graph.edges,
      });
    }

    function plain() {
      return {
        version: graph.version,
        nodes: graph.nodes.map(function (n) { return {
          id: n.id, name: n.name, type: n.type, subject: n.subject, level: n.level, description: n.description,
        }; }),
        edges: graph.edges.map(function (e) { return {
          from: e.from, to: e.to, type: e.type, required_level: e.required_level,
        }; }),
      };
    }

    function snapshot() {
      return { graph: plain(), revision: revision };
    }

    function emit() {
      revision++;
      listeners.forEach(function (fn) {
        try { fn(revision); } catch (err) { /* 订阅者异常不应打断数据层 */ }
      });
    }

    function notify() {
      rebuild();
      emit();
    }

    function replace(next, resetBaseline, keepHistory) {
      graph = {
        version: Number(next.version) || 1,
        nodes: (next.nodes || []).map(function (n) { return normalizeNode(n, opts.defaultSubject); }).filter(Boolean),
        edges: [],
      };
      var ids = new Set(graph.nodes.map(function (n) { return n.id; }));
      var seen = new Set();
      (next.edges || []).forEach(function (raw) {
        var e = normalizeEdge(raw);
        if (!e || !ids.has(e.from) || !ids.has(e.to) || e.from === e.to) return;
        var key = e.from + "|" + e.to;
        if (seen.has(key)) return;
        seen.add(key);
        graph.edges.push(e);
      });
      if (!keepHistory) { past = []; future = []; }
      if (resetBaseline) baseline = JSON.stringify(plain());
      notify();
    }

    function pushHistory() {
      past.push(snapshot());
      if (past.length > MAX_HISTORY) past.shift();
      future = [];
    }

    /**
     * 唯一的数据修改入口：先入栈，再执行，再重建索引并通知。
     * fn 返回 false / null 表示没有实际变化，此时回滚刚压入的历史。
     */
    function mutate(fn) {
      var before = JSON.stringify(plain());
      pushHistory();
      var draft = plain();
      var result = fn(draft);
      var next = result && result.nodes ? result : draft;
      replace(next, false, true);
      if (JSON.stringify(plain()) === before) {
        past.pop();
        return false;
      }
      return true;
    }

    function addNode(draft) {
      var id = String((draft && draft.id) || "").trim();
      if (!NODE_ID_RE.test(id)) return { ok: false, code: "BAD_ID", message: "ID 必须由小写字母组成，并用单个短横线分隔" };
      if (dep.nodeById.has(id)) return { ok: false, code: "DUP_ID", message: "节点 ID 已存在：" + id };
      var subject = (draft && draft.subject) || opts.defaultSubject || (graph.nodes[0] && graph.nodes[0].subject) || "custom";
      var node = {
        id: id,
        name: (draft && draft.name && draft.name.trim()) || id,
        type: NODE_TYPES.indexOf(draft && draft.type) >= 0 ? draft.type : "concept",
        subject: subject,
        level: (draft && draft.level) || "unknown",
        description: (draft && draft.description) || "",
      };
      mutate(function (g) { g.nodes.push(node); return g; });
      return { ok: true, node: node };
    }

    function updateNode(id, patch) {
      if (!dep.nodeById.has(id)) return { ok: false, code: "NOT_FOUND", message: "节点不存在：" + id };
      var changed = mutate(function (g) {
        var n = g.nodes.find(function (x) { return x.id === id; });
        if (!n) return g;
        if (typeof patch.name === "string") n.name = patch.name.trim() || n.name;
        if (NODE_TYPES.indexOf(patch.type) >= 0) n.type = patch.type;
        if (typeof patch.level === "string" && patch.level) n.level = patch.level;
        if (typeof patch.description === "string") n.description = patch.description;
        if (typeof patch.subject === "string" && patch.subject) n.subject = patch.subject;
        return g;
      });
      return { ok: changed };
    }

    function deleteNode(id) {
      if (!dep.nodeById.has(id)) return { ok: false, code: "NOT_FOUND" };
      var removedEdges = graph.edges.filter(function (e) { return e.from === id || e.to === id; }).length;
      mutate(function (g) {
        g.nodes = g.nodes.filter(function (n) { return n.id !== id; });
        g.edges = g.edges.filter(function (e) { return e.from !== id && e.to !== id; });
        return g;
      });
      return { ok: true, removedEdges: removedEdges };
    }

    /** 成环检测：只针对「加这一条边」做一次 DFS，不重建整图。 */
    function wouldCycle(from, to) {
      var out = new Map();
      graph.edges.forEach(function (e) {
        if (e.type === "helpful") return;
        if (!out.has(e.from)) out.set(e.from, []);
        out.get(e.from).push(e.to);
      });
      if (!out.has(from)) out.set(from, []);
      out.get(from).push(to);
      var seen = new Set();
      var stack = [to];
      while (stack.length) {
        var cur = stack.pop();
        if (cur === from) return true;
        if (seen.has(cur)) continue;
        seen.add(cur);
        (out.get(cur) || []).forEach(function (nx) { stack.push(nx); });
      }
      return false;
    }

    function addEdge(from, to, type) {
      if (!dep.nodeById.has(from) || !dep.nodeById.has(to)) return { ok: false, code: "NOT_FOUND", message: "边的两端必须都存在" };
      if (from === to) return { ok: false, code: "SELF", message: "不能连自己" };
      if (graph.edges.some(function (e) { return e.from === from && e.to === to; })) {
        return { ok: false, code: "DUP", message: "这条依赖已存在" };
      }
      if (wouldCycle(from, to)) return { ok: false, code: "CYCLE", message: "会形成环，已拒绝" };
      var edge = { from: from, to: to, type: EDGE_TYPES.indexOf(type) >= 0 ? type : "required", required_level: null };
      mutate(function (g) { g.edges.push(edge); return g; });
      return { ok: true, edge: edge };
    }

    function updateEdge(from, to, patch) {
      var found = graph.edges.some(function (e) { return e.from === from && e.to === to; });
      if (!found) return { ok: false, code: "NOT_FOUND" };
      mutate(function (g) {
        var e = g.edges.find(function (x) { return x.from === from && x.to === to; });
        if (EDGE_TYPES.indexOf(patch.type) >= 0) e.type = patch.type;
        if (patch.required_level === null || typeof patch.required_level === "string") e.required_level = patch.required_level || null;
        return g;
      });
      return { ok: true };
    }

    function deleteEdge(from, to) {
      if (!graph.edges.some(function (e) { return e.from === from && e.to === to; })) {
        return { ok: false, code: "NOT_FOUND" };
      }
      mutate(function (g) {
        g.edges = g.edges.filter(function (e) { return !(e.from === from && e.to === to); });
        return g;
      });
      return { ok: true };
    }

    function duplicateNode(id) {
      var src = dep.nodeById.get(id);
      if (!src) return { ok: false, code: "NOT_FOUND" };
      var taken = new Set(graph.nodes.map(function (n) { return n.id; }));
      var newId = uniqueId(id + "-copy", taken);
      var copy = {
        id: newId, name: src.name + "（副本）", type: src.type,
        subject: src.subject, level: src.level || "unknown", description: src.description || "",
      };
      mutate(function (g) { g.nodes.push(copy); return g; });
      return { ok: true, node: copy };
    }

    function undo() {
      var prev = past.pop();
      if (!prev) return false;
      future.push(snapshot());
      replace(prev.graph, false, true);
      return true;
    }

    function redo() {
      var next = future.pop();
      if (!next) return false;
      past.push(snapshot());
      replace(next.graph, false, true);
      return true;
    }

    function validate() {
      return dep.validate();
    }

    function stats() {
      return dep.stats();
    }

    /** 导出为可直接替换 knowledge/<subject>/*.yaml 的结构。 */
    function toPlain(subject) {
      var nodes = graph.nodes.filter(function (n) { return !subject || subject === "all" || n.subject === subject; });
      var ids = new Set(nodes.map(function (n) { return n.id; }));
      var edges = graph.edges.filter(function (e) { return ids.has(e.from) && ids.has(e.to); });
      return {
        version: 1,
        nodes: nodes.map(function (n) {
          var out = { id: n.id, name: n.name, type: n.type };
          if (n.subject) out.domain = n.subject;
          if (n.level && n.level !== "unknown") out.level = n.level;
          if (n.description) out.description = n.description;
          return out;
        }),
        edges: edges.map(function (e) {
          var out = { from: e.from, to: e.to, type: e.type };
          if (e.required_level) out.required_level = e.required_level;
          return out;
        }),
      };
    }

    /** 导出为可发布的 dep-map/v1 结构（带 stats / subjects / labels）。 */
    function toPublishJSON(meta) {
      var m = meta || {};
      var subjects = {};
      graph.nodes.forEach(function (n) {
        if (!subjects[n.subject]) {
          subjects[n.subject] = { id: n.subject, name: n.subject, nodeCount: 0, levels: [] };
        }
        subjects[n.subject].nodeCount++;
        if (subjects[n.subject].levels.indexOf(n.level) === -1) subjects[n.subject].levels.push(n.level);
      });
      var list = Object.keys(subjects).map(function (k) {
        return {
          id: subjects[k].id,
          name: subjects[k].name,
          nodeCount: subjects[k].nodeCount,
          edgeCount: graph.edges.filter(function (e) {
            var n = dep.nodeById.get(e.from);
            return n && n.subject === k;
          }).length,
          levels: subjects[k].levels.sort(),
        };
      });
      return {
        schema: Core.SCHEMA,
        title: m.title || opts.title || "前置依赖地图",
        generatedAt: new Date().toISOString(),
        source: { generator: "dep-map viewer（本地编辑导出）", commit: m.commit || null, files: [] },
        labels: {
          nodeTypes: Core.NODE_TYPE_LABELS,
          edgeTypes: Core.EDGE_TYPE_LABELS,
          levels: Core.LEVEL_LABELS,
          mastery: Core.MASTERY_LABELS,
        },
        subjects: list,
        nodes: graph.nodes.map(function (n) { return {
          id: n.id, name: n.name, type: n.type, subject: n.subject, level: n.level, description: n.description,
        }; }),
        edges: graph.edges.map(function (e) { return {
          from: e.from, to: e.to, type: e.type, required_level: e.required_level,
        }; }),
        stats: dep.stats(),
        issues: dep.validate().issues,
      };
    }

    /** 导入 JSON（dep-map/v1 或 {nodes,edges}）或已解析的 YAML 对象。 */
    function importData(raw, fallbackSubject, importOpts) {
      if (!raw || typeof raw !== "object") return { ok: false, message: "数据不是对象" };
      var nodes = Array.isArray(raw.nodes) ? raw.nodes : null;
      var edges = Array.isArray(raw.edges) ? raw.edges : null;
      if (!nodes) return { ok: false, message: "缺少 nodes 数组" };
      var normalized = [];
      var bad = 0;
      nodes.forEach(function (n) {
        var node = normalizeNode(n, fallbackSubject || opts.defaultSubject);
        if (node) normalized.push(node);
        else bad++;
      });
      if (normalized.length === 0) return { ok: false, message: "没有可用的节点" };
      // 正常导入视为新基线；恢复草稿时保留原基线，才能继续显示「未保存」
      var asNewBaseline = !(importOpts && importOpts.asDraft);
      replace({ version: raw.version || 1, nodes: normalized, edges: edges || [] }, asNewBaseline, false);
      return {
        ok: true,
        nodeCount: normalized.length,
        edgeCount: graph.edges.length,
        skipped: bad,
      };
    }

    function reset() {
      var parsed = JSON.parse(baseline);
      replace(parsed, true, false);
    }

    function isDirty() {
      return JSON.stringify(plain()) !== baseline;
    }

    function getGraph() { return graph; }
    function getDep() { return dep; }
    function subscribe(fn) {
      listeners.push(fn);
      return function () {
        listeners = listeners.filter(function (f) { return f !== fn; });
      };
    }

    // 初始化
    replace({
      version: opts.version || 1,
      nodes: opts.nodes || [],
      edges: opts.edges || [],
    }, true, false);

    return {
      getGraph: getGraph,
      getDep: getDep,
      getRevision: function () { return revision; },
      plain: plain,
      isDirty: isDirty,
      canUndo: function () { return past.length > 0; },
      canRedo: function () { return future.length > 0; },
      undo: undo,
      redo: redo,
      addNode: addNode,
      updateNode: updateNode,
      deleteNode: deleteNode,
      addEdge: addEdge,
      updateEdge: updateEdge,
      deleteEdge: deleteEdge,
      duplicateNode: duplicateNode,
      replaceAll: function (next) { replace(next, false); },
      importData: importData,
      reset: reset,
      validate: validate,
      stats: stats,
      toPlain: toPlain,
      toPublishJSON: toPublishJSON,
      subscribe: subscribe,
      uniqueId: function (base) {
        return uniqueId(base, new Set(graph.nodes.map(function (n) { return n.id; })));
      },
      NODE_ID_RE: NODE_ID_RE,
      NODE_TYPES: NODE_TYPES,
      EDGE_TYPES: EDGE_TYPES,
    };
  }

  return { createStore: createStore, NODE_ID_RE: NODE_ID_RE, NODE_TYPES: NODE_TYPES, EDGE_TYPES: EDGE_TYPES };
});
