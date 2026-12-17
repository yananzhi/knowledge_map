/**
 * depmap-core.js — 前置依赖地图的纯查询内核（零依赖，浏览器 / Node 通用）。
 *
 * 设计目标：
 *   1. 数据与渲染分离：内核只认识 `dep-map/v1` 的图数据，不碰 DOM。
 *   2. 同一套语义同时服务网页、脚本与 AI：
 *        - 边方向恒定：from = 前置知识，to = 目标知识（学完 from 才能学 to）。
 *        - depth = 距目标的最短依赖距离，直接前置为 1。
 *        - required 是硬前置；helpful 是「建议一起学」，默认纳入查询，
 *          可显式 includeHelpful:false 只看硬前置。
 *   3. 所有查询都是纯函数，可单测、可在 Node 里直接跑。
 *
 * 文件格式为 UMD：浏览器用 <script> 拿到 globalThis.DepMapCore，
 * Node 用 require() 拿到同一对象。刻意不用 ESM —— 发布产物需要支持
 * 直接双击 index.html（file:// 下浏览器会拦截外部 ES module）。
 */
(function (root, factory) {
  "use strict";
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.DepMapCore = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  /** 数据契约版本。字段变更必须升版本，AI/第三方据此判断兼容性。 */
  var SCHEMA = "dep-map/v1";

  var NODE_TYPE_LABELS = {
    concept: "概念",
    skill: "技能",
    experience: "经验",
  };

  var EDGE_TYPE_LABELS = {
    required: "必需",
    helpful: "建议",
  };

  var LEVEL_LABELS = {
    elementary: "小学",
    "middle-school": "初中",
    "high-school": "高中",
    unknown: "未标注",
  };

  var MASTERY_LABELS = {
    introduced: "了解",
    understand: "理解",
    practice: "会练",
    fluent: "熟练",
    mastered: "掌握",
  };

  function labelOf(table, key, fallback) {
    if (key === undefined || key === null || key === "") return fallback || "";
    return table[key] || String(key);
  }

  /** 稳定排序：中文按 localeCompare，保证不同环境下顺序一致。 */
  function byName(a, b) {
    return String(a.name || a.id).localeCompare(String(b.name || b.id), "zh-Hans-CN");
  }

  /**
   * 建立内存索引。
   * @param {object} raw `dep-map/v1` 数据（见 AI-GUIDE.md）
   */
  function createDepMap(raw) {
    if (!raw || typeof raw !== "object") {
      throw new Error("DepMap: 数据为空或不是对象");
    }
    if (raw.schema && raw.schema !== SCHEMA) {
      throw new Error("DepMap: 不支持的 schema " + raw.schema + "（期望 " + SCHEMA + "）");
    }

    var nodes = Array.isArray(raw.nodes) ? raw.nodes.slice() : [];
    var edges = Array.isArray(raw.edges) ? raw.edges.slice() : [];
    var subjectNames = new Map(
      (Array.isArray(raw.subjects) ? raw.subjects : []).map(function (s) {
        return [s.id, s.name];
      }),
    );
    function subjectNameOf(id) {
      return subjectNames.get(id) || id || "未标注";
    }
    var nodeById = new Map();
    // 命名以节点自身视角：
    //   prereqOf[id]    = 它的直接前置（别人 → 它，入边）
    //   dependentOf[id] = 直接依赖它的后继（它 → 别人，出边）
    var prereqOf = new Map();
    var dependentOf = new Map();
    var edgeKey = new Map(); // "from|to" -> edge

    nodes.forEach(function (n) {
      if (!n || typeof n.id !== "string") return;
      nodeById.set(n.id, n);
      if (!prereqOf.has(n.id)) prereqOf.set(n.id, []);
      if (!dependentOf.has(n.id)) dependentOf.set(n.id, []);
    });

    var dangling = [];
    var selfLoops = [];
    edges.forEach(function (e) {
      if (!e || typeof e.from !== "string" || typeof e.to !== "string") return;
      if (!nodeById.has(e.from) || !nodeById.has(e.to)) {
        dangling.push(e);
        return;
      }
      if (e.from === e.to) {
        selfLoops.push(e);
        return;
      }
      var key = e.from + "|" + e.to;
      if (!edgeKey.has(key)) edgeKey.set(key, e);
      // 契约：from = 前置，to = 目标 ⇒ from 的后继含 to；to 的前置含 from。
      var outs = dependentOf.get(e.from);
      if (outs.indexOf(e.to) === -1) outs.push(e.to);
      var ins = prereqOf.get(e.to);
      if (ins.indexOf(e.from) === -1) ins.push(e.from);
    });

    function node(id) {
      return nodeById.get(id) || null;
    }

    /** 精确 id → 精确名（忽略大小写）→ 唯一子串；多义返回 candidates。 */
    function getNode(query) {
      var q = String(query || "").trim();
      if (!q) return { exact: null, candidates: [] };
      if (nodeById.has(q)) return { exact: nodeById.get(q), candidates: [] };
      var lower = q.toLowerCase();
      var all = Array.from(nodeById.values());
      var byName = all.filter(function (n) {
        return String(n.name || "").trim().toLowerCase() === lower;
      });
      if (byName.length === 1) return { exact: byName[0], candidates: [] };
      if (byName.length > 1) return { exact: null, candidates: byName };
      var partial = all.filter(function (n) {
        return (
          String(n.name || "").toLowerCase().indexOf(lower) !== -1 ||
          String(n.id || "").toLowerCase().indexOf(lower) !== -1
        );
      });
      if (partial.length === 1) return { exact: partial[0], candidates: [] };
      return { exact: null, candidates: partial.slice(0, 20) };
    }

    /** 按名称/id 的模糊搜索，可叠加学科、学段、类型过滤。 */
    function search(query, opts) {
      var o = opts || {};
      var q = String(query || "").trim().toLowerCase();
      var limit = o.limit > 0 ? o.limit : 200;
      var out = nodes.filter(function (n) {
        if (o.subject && o.subject !== "all" && n.subject !== o.subject) return false;
        if (o.level && o.level !== "all" && (n.level || "unknown") !== o.level) return false;
        if (o.type && o.type !== "all" && n.type !== o.type) return false;
        if (!q) return true;
        return (
          String(n.name || "").toLowerCase().indexOf(q) !== -1 ||
          String(n.id || "").toLowerCase().indexOf(q) !== -1 ||
          String(n.description || "").toLowerCase().indexOf(q) !== -1
        );
      });
      out.sort(byName);
      return out.slice(0, limit);
    }

    /**
     * 传递闭包（BFS，取最短距离）。
     * direction="up"：目标 → 它的前置；"down"：节点 → 依赖它的后继。
     * 返回 [{id, name, depth, type, via}]，depth 从 1 开始。
     */
    function closure(startId, direction, opts) {
      var o = opts || {};
      var maxDepth = o.depth === Infinity || o.depth === undefined ? Infinity : Math.max(1, o.depth);
      var includeHelpful = o.includeHelpful !== false;
      var nextOf = direction === "down" ? dependentOf : prereqOf;
      if (!nodeById.has(startId)) return [];

      var best = new Map();
      var queue = [];
      var startNext = nextOf.get(startId) || [];
      startNext.forEach(function (id) {
        queue.push({ id: id, depth: 1, via: startId });
      });

      var head = 0;
      while (head < queue.length) {
        var cur = queue[head++];
        if (cur.depth > maxDepth) continue;
        var e = edgeKey.get(direction === "down" ? cur.via + "|" + cur.id : cur.id + "|" + cur.via);
        var edgeType = e ? e.type : "required";
        if (edgeType === "helpful" && !includeHelpful) continue;
        var known = best.get(cur.id);
        if (known && known.depth <= cur.depth) continue;
        var n = nodeById.get(cur.id);
        best.set(cur.id, {
          id: cur.id,
          name: n ? n.name : cur.id,
          depth: cur.depth,
          type: edgeType,
          via: cur.via,
          requiredLevel: e ? e.required_level || null : null,
        });
        (nextOf.get(cur.id) || []).forEach(function (nextId) {
          queue.push({ id: nextId, depth: cur.depth + 1, via: cur.id });
        });
      }

      var list = Array.from(best.values());
      list.sort(function (a, b) {
        return a.depth - b.depth || a.id.localeCompare(b.id);
      });
      return list;
    }

    function directPrerequisites(id) {
      var out = (prereqOf.get(id) || []).map(function (pid) {
        var e = edgeKey.get(pid + "|" + id);
        var n = nodeById.get(pid);
        return { id: pid, name: n ? n.name : pid, type: e ? e.type : "required", requiredLevel: e ? e.required_level || null : null };
      });
      out.sort(byName);
      return out;
    }

    function directDependents(id) {
      var out = (dependentOf.get(id) || []).map(function (did) {
        var e = edgeKey.get(id + "|" + did);
        var n = nodeById.get(did);
        return { id: did, name: n ? n.name : did, type: e ? e.type : "required", requiredLevel: e ? e.required_level || null : null };
      });
      out.sort(byName);
      return out;
    }

    /**
     * 有向最短路径：从 from 沿「前置 → 目标」方向走到 to。
     * 返回 { ids, nodes } 或 null（无通路）。
     */
    function path(fromId, toId) {
      if (!nodeById.has(fromId) || !nodeById.has(toId)) return null;
      if (fromId === toId) return { ids: [fromId], nodes: [node(fromId)] };
      var prev = new Map();
      var seen = new Set([fromId]);
      var queue = [fromId];
      var head = 0;
      while (head < queue.length) {
        var cur = queue[head++];
        var nexts = dependentOf.get(cur) || [];
        for (var i = 0; i < nexts.length; i++) {
          var nx = nexts[i];
          if (seen.has(nx)) continue;
          seen.add(nx);
          prev.set(nx, cur);
          if (nx === toId) {
            var ids = [toId];
            var walk = toId;
            while (prev.has(walk)) {
              walk = prev.get(walk);
              ids.unshift(walk);
            }
            return { ids: ids, nodes: ids.map(function (id) { return node(id); }) };
          }
          queue.push(nx);
        }
      }
      return null;
    }

    /**
     * 子集的合法拓扑序（只走 required 边，基础在前）。
     * 同层用 depth 降序 + 名称稳定排序，保证输出可复现。
     */
    function topoOrder(subsetIds) {
      var set = new Set(Array.isArray(subsetIds) ? subsetIds : []);
      var indeg = new Map();
      var outEdges = new Map();
      set.forEach(function (id) {
        indeg.set(id, 0);
        outEdges.set(id, []);
      });
      edges.forEach(function (e) {
        if (!set.has(e.from) || !set.has(e.to) || e.from === e.to) return;
        if (e.type === "helpful") return;
        outEdges.get(e.from).push(e.to);
        indeg.set(e.to, (indeg.get(e.to) || 0) + 1);
      });
      var depthMap = depths();
      var ready = Array.from(set).filter(function (id) { return indeg.get(id) === 0; });
      // 全图 depth 小 = 更靠近根 = 更基础，优先出队
      ready.sort(function (a, b) {
        return (depthMap.get(a) || 0) - (depthMap.get(b) || 0) || a.localeCompare(b);
      });
      var order = [];
      var head = 0;
      while (head < ready.length) {
        var cur = ready[head++];
        order.push(cur);
        (outEdges.get(cur) || []).forEach(function (nx) {
          indeg.set(nx, indeg.get(nx) - 1);
          if (indeg.get(nx) === 0) ready.push(nx);
        });
        // 每轮保持"更基础的先出"：新入队节点插到合适位置
        var tail = ready.slice(head).sort(function (a, b) {
          return (depthMap.get(a) || 0) - (depthMap.get(b) || 0) || a.localeCompare(b);
        });
        ready.length = head;
        tail.forEach(function (id) { ready.push(id); });
      }
      // 有环或异常时兜底：把剩余节点按原顺序补上，绝不丢节点
      if (order.length < set.size) {
        set.forEach(function (id) { if (order.indexOf(id) === -1) order.push(id); });
      }
      return order.map(function (id) { return nodeById.get(id); }).filter(Boolean);
    }

    /**
     * 给定「已掌握集合」，算出学 target 还缺什么。
     * 只走 required 边（helpful 不算硬缺口），返回按学习顺序（由基础到目标）排列。
     */
    function learningPlan(knownIds, targetId) {
      var known = new Set(Array.isArray(knownIds) ? knownIds : []);
      if (!nodeById.has(targetId)) return null;
      var need = closure(targetId, "up", { includeHelpful: false, depth: Infinity });
      var missing = need.filter(function (hit) { return !known.has(hit.id); });
      missing.sort(function (a, b) {
        return b.depth - a.depth || a.id.localeCompare(b.id);
      });
      // 拓扑序保证「先学前置、再学后继」；同层按 depth 与名称稳定排列。
      var ordered = topoOrder(missing.map(function (m) { return m.id; }));
      var order = ordered.map(function (n) {
        var m = missing.find(function (x) { return x.id === n.id; });
        return { id: n.id, name: n.name, depth: m ? m.depth : 0, type: m ? m.type : "required", via: m ? m.via : null };
      });
      order.push({ id: targetId, name: node(targetId).name, depth: 0, type: "target", via: null });
      return {
        target: { id: targetId, name: node(targetId).name },
        missing: missing,
        order: order,
        knownCount: need.length - missing.length,
        needCount: need.length,
      };
    }

    /** 多个目标共同依赖的前置（按出现次数降序）。 */
    function commonPrerequisites(ids) {
      var list = Array.isArray(ids) ? ids : [];
      var count = new Map();
      list.forEach(function (id) {
        var seen = new Set();
        closure(id, "up", { includeHelpful: false, depth: Infinity }).forEach(function (hit) {
          if (seen.has(hit.id)) return;
          seen.add(hit.id);
          count.set(hit.id, (count.get(hit.id) || 0) + 1);
        });
      });
      var out = [];
      count.forEach(function (n, id) {
        if (n > 1) out.push({ id: id, name: nodeById.get(id) ? nodeById.get(id).name : id, count: n });
      });
      out.sort(function (a, b) { return b.count - a.count || a.id.localeCompare(b.id); });
      return out;
    }

    /** 影响面：有多少节点（直接/传递）依赖它。 */
    function impact(id) {
      var direct = directDependents(id).length;
      var total = closure(id, "down", { includeHelpful: false, depth: Infinity }).length;
      return { direct: direct, total: total };
    }

    /** 关键基础节点：被最多节点（传递）依赖的节点。 */
    function criticalNodes(opts) {
      var o = opts || {};
      var limit = o.limit > 0 ? o.limit : 12;
      var list = nodes.filter(function (n) {
        return !o.subject || o.subject === "all" || n.subject === o.subject;
      });
      var scored = list.map(function (n) {
        return {
          id: n.id,
          name: n.name,
          subject: n.subject,
          level: n.level,
          direct: directDependents(n.id).length,
          total: closure(n.id, "down", { includeHelpful: false, depth: Infinity }).length,
        };
      });
      scored.sort(function (a, b) { return b.total - a.total || b.direct - a.direct || a.id.localeCompare(b.id); });
      return scored.slice(0, limit);
    }

    function roots(opts) {
      var o = opts || {};
      return nodes
        .filter(function (n) {
          if (o.subject && o.subject !== "all" && n.subject !== o.subject) return false;
          return directPrerequisites(n.id).length === 0;
        })
        .sort(byName);
    }

    function leaves(opts) {
      var o = opts || {};
      return nodes
        .filter(function (n) {
          if (o.subject && o.subject !== "all" && n.subject !== o.subject) return false;
          return directDependents(n.id).length === 0;
        })
        .sort(byName);
    }

    /** 既无前置也无后继的孤立节点（数据质量信号，通常需要补边）。 */
    function isolated() {
      return nodes
        .filter(function (n) {
          return directPrerequisites(n.id).length === 0 && directDependents(n.id).length === 0;
        })
        .sort(byName);
    }

    /** 完整校验：重复 id、悬空边、自环、环、重复边、缺字段。 */
    function validate() {
      var issues = [];
      var seen = new Set();
      nodes.forEach(function (n) {
        if (!n || typeof n.id !== "string" || !n.id) {
          issues.push({ code: "NODE_INVALID", message: "存在缺少 id 的节点" });
          return;
        }
        if (seen.has(n.id)) issues.push({ code: "NODE_DUPLICATE", id: n.id, message: "节点 id 重复：" + n.id });
        seen.add(n.id);
        if (!n.name) issues.push({ code: "NODE_NO_NAME", id: n.id, message: "节点缺少 name：" + n.id });
        if (!n.type) issues.push({ code: "NODE_NO_TYPE", id: n.id, message: "节点缺少 type：" + n.id });
      });
      var pairs = new Map();
      edges.forEach(function (e) {
        if (!e || !e.from || !e.to) {
          issues.push({ code: "EDGE_INVALID", message: "存在缺少 from/to 的边" });
          return;
        }
        if (!seen.has(e.from) || !seen.has(e.to)) {
          issues.push({ code: "EDGE_DANGLING", message: "悬空边：" + e.from + " → " + e.to });
          return;
        }
        if (e.from === e.to) {
          issues.push({ code: "EDGE_SELF_LOOP", message: "自环：" + e.from });
          return;
        }
        var key = e.from + "|" + e.to;
        if (pairs.has(key)) issues.push({ code: "EDGE_DUPLICATE", message: "重复边：" + e.from + " → " + e.to });
        pairs.set(key, true);
      });
      var cycles = findCycles();
      cycles.forEach(function (cycle) {
        issues.push({ code: "CYCLE", message: "存在环：" + cycle.join(" → "), cycle: cycle });
      });
      return { ok: issues.length === 0, issues: issues };
    }

    /** 返回所有简单环（DFS，带路径），正常运行的数据应为空数组。 */
    function findCycles() {
      var color = new Map();
      var stack = [];
      var found = [];
      var seenCycle = new Set();

      function dfs(u) {
        color.set(u, 1);
        stack.push(u);
        var nexts = dependentOf.get(u) || [];
        for (var i = 0; i < nexts.length; i++) {
          var v = nexts[i];
          if (color.get(v) === 1) {
            var start = stack.indexOf(v);
            if (start !== -1) {
              var cycle = stack.slice(start).concat(v);
              var key = cycle.slice(0, -1).slice().sort().join("|");
              if (!seenCycle.has(key)) {
                seenCycle.add(key);
                found.push(cycle);
              }
            }
          } else if (!color.get(v)) {
            dfs(v);
          }
        }
        stack.pop();
        color.set(u, 2);
      }

      nodes.forEach(function (n) {
        if (!color.get(n.id)) dfs(n.id);
      });
      return found;
    }

    /** 深度：无前置 = 0；其余 = 前置最大深度 + 1。环上节点按 0 处理。 */
    function depths() {
      var indegree = new Map();
      var depth = new Map();
      nodes.forEach(function (n) {
        indegree.set(n.id, 0);
        depth.set(n.id, 0);
      });
      edges.forEach(function (e) {
        if (!nodeById.has(e.from) || !nodeById.has(e.to) || e.from === e.to) return;
        indegree.set(e.to, (indegree.get(e.to) || 0) + 1);
      });
      var queue = nodes.filter(function (n) { return indegree.get(n.id) === 0; }).map(function (n) { return n.id; });
      var head = 0;
      while (head < queue.length) {
        var cur = queue[head++];
        var d = depth.get(cur) || 0;
        (dependentOf.get(cur) || []).forEach(function (nx) {
          if (d + 1 > (depth.get(nx) || 0)) depth.set(nx, d + 1);
          indegree.set(nx, (indegree.get(nx) || 1) - 1);
          if (indegree.get(nx) === 0) queue.push(nx);
        });
      }
      return depth;
    }

    function stats() {
      var d = depths();
      var maxDepth = 0;
      d.forEach(function (v) { if (v > maxDepth) maxDepth = v; });
      var crossSubject = 0;
      edges.forEach(function (e) {
        var a = nodeById.get(e.from);
        var b = nodeById.get(e.to);
        if (a && b && a.subject && b.subject && a.subject !== b.subject) crossSubject++;
      });
      var requiredCount = edges.filter(function (e) { return e.type !== "helpful"; }).length;
      return {
        nodeCount: nodes.length,
        edgeCount: edges.length,
        requiredCount: requiredCount,
        helpfulCount: edges.length - requiredCount,
        crossSubjectCount: crossSubject,
        rootCount: roots().length,
        leafCount: leaves().length,
        isolatedCount: isolated().length,
        maxDepth: maxDepth,
        cycleCount: findCycles().length,
        subjectCount: new Set(nodes.map(function (n) { return n.subject; })).size,
      };
    }

    /** 单节点 Markdown 报告（可直接贴进对话/文档）。 */
    function report(id) {
      var n = node(id);
      if (!n) return "找不到节点：" + id;
      var pre = directPrerequisites(id);
      var post = directDependents(id);
      var indirect = closure(id, "up", { includeHelpful: true, depth: 3 });
      var lines = [];
      lines.push("## " + n.name + "（`" + n.id + "`）");
      lines.push("");
      lines.push(
        "- 学科：" + subjectNameOf(n.subject) +
        " ｜ 学段：" + labelOf(LEVEL_LABELS, n.level) +
        " ｜ 类型：" + labelOf(NODE_TYPE_LABELS, n.type)
      );
      if (n.description) {
        lines.push("- 说明：" + String(n.description).replace(/\s+/g, " ").trim());
      }
      lines.push("");
      lines.push("### 直接前置（" + pre.length + "）");
      if (pre.length === 0) lines.push("无 —— 这是该学科的基础节点。");
      pre.forEach(function (p) {
        lines.push(
          "- " + p.name + "（`" + p.id + "`，" + labelOf(EDGE_TYPE_LABELS, p.type) +
          (p.requiredLevel ? "，" + labelOf(MASTERY_LABELS, p.requiredLevel) : "") + "）"
        );
      });
      if (indirect.length > 0) {
        lines.push("");
        lines.push("### 间接前置（3 层内，共 " + indirect.length + "）");
        indirect.forEach(function (h) {
          lines.push("- 深度 " + h.depth + "：" + h.name + "（经 " + (node(h.via) ? node(h.via).name : h.via) + "）");
        });
      }
      lines.push("");
      lines.push("### 后继（谁依赖它，共 " + post.length + "）");
      if (post.length === 0) lines.push("无 —— 这是该学科的末端节点。");
      post.forEach(function (p) {
        lines.push("- " + p.name + "（`" + p.id + "`，" + labelOf(EDGE_TYPE_LABELS, p.type) + "）");
      });
      return lines.join("\n");
    }

    return {
      schema: SCHEMA,
      data: raw,
      nodes: nodes,
      edges: edges,
      nodeById: nodeById,
      subjectName: subjectNameOf,
      getNode: getNode,
      search: search,
      directPrerequisites: directPrerequisites,
      directDependents: directDependents,
      prerequisites: function (id, opts) { return closure(id, "up", opts); },
      dependents: function (id, opts) { return closure(id, "down", opts); },
      path: path,
      learningPlan: learningPlan,
      commonPrerequisites: commonPrerequisites,
      impact: impact,
      criticalNodes: criticalNodes,
      roots: roots,
      leaves: leaves,
      isolated: isolated,
      validate: validate,
      findCycles: findCycles,
      depths: depths,
      stats: stats,
      report: report,
    };
  }

  return {
    SCHEMA: SCHEMA,
    NODE_TYPE_LABELS: NODE_TYPE_LABELS,
    EDGE_TYPE_LABELS: EDGE_TYPE_LABELS,
    LEVEL_LABELS: LEVEL_LABELS,
    MASTERY_LABELS: MASTERY_LABELS,
    createDepMap: createDepMap,
    labelOf: labelOf,
  };
});
