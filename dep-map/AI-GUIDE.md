# 前置依赖地图 · API 与 AI 使用规范

版本：`dep-map/v1`
适用范围：`dep-map/data/graph.json`、`dep-map/scripts/query.mjs`、`dep-map/viewer/core/depmap-core.js`、`dep-map/dist/`

这份文档解决一件事：**让另一个程序或 AI，在不了解本仓库的前提下，也能正确地读取、查询、引用这张前置依赖地图。**

---

## 0. 给 AI 的系统提示词（可直接粘贴）

```text
你可以使用一张确定性的「前置依赖地图」来回答学习顺序问题。它是 DAG（有向无环图），
不是你的推测，也不是课程目录。必须遵守以下规则：

【数据与工具】
- 数据文件：dep-map/data/graph.json（schema = dep-map/v1）
- 查询命令（在仓库根目录执行）：
    node dep-map/scripts/query.mjs stats
    node dep-map/scripts/query.mjs search <关键词>
    node dep-map/scripts/query.mjs node <名称或ID>
    node dep-map/scripts/query.mjs prereq <名称或ID> --depth 3
    node dep-map/scripts/query.mjs dependents <名称或ID> --depth 2
    node dep-map/scripts/query.mjs path <起点> <目标>
    node dep-map/scripts/query.mjs plan <目标> --known "已掌握A,已掌握B"
    node dep-map/scripts/query.mjs critical --limit 10
    node dep-map/scripts/query.mjs validate
  所有命令都支持 --json，便于解析。

【语义】
- 边 from → to 表示 from 是 to 的前置知识（学 to 之前要先会 from）。
- depth：距目标的距离。直接前置 depth = 1，间接 +1。
- required = 必需前置；helpful = 建议一起学，不是硬门槛。
- required_level 是该前置需要达到的掌握程度（introduced/understand/practice/fluent）。

【硬规则】
1. 不要凭常识补充地图里没有的依赖。查不到就说查不到。
2. 回答学习顺序前必须先调用 prereq 或 plan，不能只靠名称猜测。
3. 区分必需与建议：helpful 边不能算作「必须先学」。
4. 引用知识点时带上 id，例如「整数除法计算（math.ms.integer-div-calc）」。
5. 名称有歧义（命令返回 AMBIGUOUS / 候选列表）时，先把候选列给用户选，不要替用户决定。
6. 查不到节点（NOT_FOUND）时，先用 search 找近似名称，再决定。
7. 地图只描述知识结构，不描述学生水平；「已掌握」必须由用户提供或来自 --known。
8. 不要修改 graph.json 或 yaml 后声称已验证；改完必须重新运行 build.mjs 和 validate。

【回答格式】
- 先给结论（能不能学 / 还缺什么 / 推荐顺序），再给依据（前置链或查询结果）。
- 缺前置时输出有序列表，从最基础到目标，并标注哪些是必需。
- 无路径或数据缺失时明确说明，不要编造中间节点。
```

---

## 1. 术语与语义

| 术语 | 定义 |
| --- | --- |
| 节点 Node | 一个可独立学习/验证的知识点 |
| 边 Edge | 前置依赖，`from` = 前置，`to` = 目标 |
| 前置闭包 | 目标的所有（间接）前置集合，带最短深度 |
| 后继闭包 | 所有（间接）依赖该节点的知识点 |
| depth | 距目标的距离；直接前置 = 1，越基础越大 |
| 学习路径 | 沿 `from → to` 方向从 A 走到 B 的一条最短通路 |
| 学习计划 | 给定已掌握集合，学目标还缺的必需前置 + 目标，按拓扑序排列 |
| 影响面 | 一个节点被多少节点（传递）依赖 |
| 跨学科边 | `from.subject !== to.subject` 的边 |

### 方向约定（最重要）

```text
加法 → 乘法 → 除法
```

表示：

- 学乘法需要先会加法
- 学除法需要先会乘法
- 「加法」的后继是「乘法」；「乘法」的前置是「加法」

任何把方向读反的实现都会得到完全错误的结论。

---

## 2. 数据格式 `dep-map/v1`

### 2.1 顶层结构

```json
{
  "schema": "dep-map/v1",
  "title": "前置依赖地图分析",
  "generatedAt": "2026-11-23T05:52:33.881Z",
  "source": {
    "generator": "dep-map/scripts/build.mjs",
    "commit": "e3aa181a",
    "files": [
      { "file": "mathematics/mathematics.yaml", "subject": "mathematics", "nodeCount": 232, "edgeCount": 376 }
    ]
  },
  "labels": {
    "nodeTypes": { "concept": "概念", "skill": "技能", "experience": "经验" },
    "edgeTypes": { "required": "必需", "helpful": "建议" },
    "levels": { "elementary": "小学", "middle-school": "初中", "high-school": "高中", "unknown": "未标注" },
    "mastery": { "introduced": "了解", "understand": "理解", "practice": "会练", "fluent": "熟练" }
  },
  "subjects": [
    { "id": "mathematics", "name": "数学", "nodeCount": 232, "edgeCount": 376, "levels": ["elementary", "middle-school", "high-school"] }
  ],
  "nodes": [],
  "edges": [],
  "stats": {},
  "issues": []
}
```

### 2.2 节点

```json
{
  "id": "math.ms.integer-div-calc",
  "name": "整数除法计算",
  "type": "skill",
  "subject": "mathematics",
  "level": "elementary",
  "description": "会计算整数除法，理解余数的含义。"
}
```

必填：`id`、`name`、`type`。
`subject` 由构建器按源文件目录写入；`level` 缺失时写 `unknown`。

### 2.3 边

```json
{
  "from": "math.ms.multiplication-table",
  "to": "math.ms.integer-div-calc",
  "type": "required",
  "required_level": "fluent"
}
```

必填：`from`、`to`、`type`。
`required_level` 可为 `null`。

### 2.4 统计与问题

```json
"stats": {
  "nodeCount": 567,
  "edgeCount": 1018,
  "requiredCount": 867,
  "helpfulCount": 151,
  "crossSubjectCount": 84,
  "rootCount": 21,
  "leafCount": 162,
  "isolatedCount": 0,
  "maxDepth": 28,
  "cycleCount": 0,
  "subjectCount": 4
}
```

`issues` 是构建期告警数组，元素形如 `{ "code": "EDGE_DANGLING", "message": "..." }`。它不是运行时错误，但意味着有数据被丢弃或需要人工复核。

### 2.5 校验清单

一个合法的地图必须满足：

1. `schema === "dep-map/v1"`
2. 节点 `id` 全局唯一
3. 每条边两端都存在（无悬空边）
4. 无自环、无有向环（DAG）
5. 同方向不重复建边
6. `type` 在枚举内

用 `node dep-map/scripts/query.mjs validate` 检查。

---

## 3. 查询接口

### 3.1 CLI（最适合 AI 与脚本）

```bash
node dep-map/scripts/query.mjs <命令> [参数] [--json]
```

| 命令 | 作用 | 关键参数 |
| --- | --- | --- |
| `stats` | 数据总览 | — |
| `search <关键词>` | 按名称/ID/描述搜索 | `--subject` `--level` `--type` `--limit` |
| `node <名称\|ID>` | 单节点完整报告 | — |
| `prereq <名称\|ID>` | 前置闭包 | `--depth`（默认 3） `--required-only` |
| `dependents <名称\|ID>` | 后继闭包 | `--depth`（默认 2） `--required-only` |
| `path <起点> <目标>` | 有向最短路径 | — |
| `plan <目标>` | 学目标还缺什么 | `--known "A,B"` |
| `critical` | 关键基础节点 | `--limit` `--subject` |
| `validate` | 校验 DAG | — |

通用选项：`--data <graph.json>` 指定别的地图；`--json` 输出结构化结果。

示例：

```bash
# 学「整数除法计算」之前要会什么（只看必需，3 层内）
node dep-map/scripts/query.mjs prereq 整数除法计算 --depth 3 --required-only

# 我会数数和整数概念，学整数除法计算还缺什么
node dep-map/scripts/query.mjs plan 整数除法计算 --known "数数,整数概念"

# 从数数到整数除法计算的最短学习路径
node dep-map/scripts/query.mjs path 数数 整数除法计算

# 结构化输出（程序解析）
node dep-map/scripts/query.mjs prereq 分数除法 --json
```

退出码：`0` 成功；`2` 查不到 / 有歧义；`1` 数据或参数错误。

`--json` 成功时形如：

```json
{
  "ok": true,
  "node": { "id": "math.ms.integer-div-calc", "name": "整数除法计算" },
  "prerequisites": [
    { "id": "math.ms.integer-div-meaning", "name": "整数除法含义", "depth": 1, "type": "required", "subject": "mathematics" }
  ]
}
```

失败时：

```json
{ "ok": false, "error": "AMBIGUOUS", "query": "分数", "candidates": [{ "id": "...", "name": "..." }] }
```

### 3.2 JavaScript API

Node（CommonJS）：

```js
const core = require("./dep-map/viewer/core/depmap-core.js");
const data = require("./dep-map/data/graph.json");

const dep = core.createDepMap(data);

dep.nodeById.get("math.ms.integer-div-calc");
dep.directPrerequisites("math.ms.integer-div-calc");
dep.directDependents("math.ms.integer-div-calc");
dep.prerequisites("math.ms.integer-div-calc", { depth: 3, includeHelpful: false });
dep.dependents("math.ms.counting", { depth: 2 });
dep.path("math.ms.counting", "math.ms.integer-div-calc");
dep.learningPlan(["math.ms.counting"], "math.ms.integer-div-calc");
dep.criticalNodes({ limit: 10 });
dep.report("math.ms.integer-div-calc"); // Markdown
dep.stats();
dep.validate();
```

浏览器（经典 script，兼容 `file://`）：

```html
<script src="./core/depmap-core.js"></script>
<script>
  const dep = DepMapCore.createDepMap(window.DEP_MAP_DATA);
  console.log(dep.directPrerequisites("math.ms.integer-div-calc"));
</script>
```

方法签名：

| 方法 | 返回 |
| --- | --- |
| `getNode(query)` | `{ exact, candidates }`；先精确 ID，再精确名，再唯一子串 |
| `search(query, opts)` | 节点数组；`opts` 支持 `subject` `level` `type` `limit` |
| `directPrerequisites(id)` | `[{ id, name, type, requiredLevel }]` |
| `directDependents(id)` | 同上 |
| `prerequisites(id, { depth, includeHelpful })` | `[{ id, name, depth, type, via, requiredLevel }]` |
| `dependents(id, { depth, includeHelpful })` | 同上 |
| `path(fromId, toId)` | `{ ids, nodes }` 或 `null` |
| `learningPlan(knownIds, targetId)` | `{ target, missing, order, knownCount, needCount }` |
| `commonPrerequisites(ids)` | 多目标共同前置，按出现次数排序 |
| `impact(id)` | `{ direct, total }` |
| `criticalNodes({ limit, subject })` | 按总影响排序的节点 |
| `roots({ subject })` / `leaves({ subject })` / `isolated()` | 节点数组 |
| `stats()` | 与 `graph.json` 的 `stats` 同构 |
| `validate()` | `{ ok, issues }` |
| `report(id)` | Markdown 字符串 |

注意：`prerequisites` / `dependents` 默认 `includeHelpful: true`（与产品一致，helpful 是教学信息）；做"硬缺口"计算时传 `false`，或直接用 `learningPlan`。

### 3.3 HTTP（静态数据）

不需要后端。`graph.json` 本身就是 API：

```bash
curl https://your-host/dep-map/graph.json
```

建议响应头：

```http
Content-Type: application/json; charset=utf-8
Cache-Control: public, max-age=300
Access-Control-Allow-Origin: *
```

如果宿主提供动态接口，只需把下列查询薄薄包一层（不要把业务逻辑复制到服务端）：

| 端点 | 等价调用 |
| --- | --- |
| `GET /api/dep-map/stats` | `dep.stats()` |
| `GET /api/dep-map/search?q=` | `dep.search(q)` |
| `GET /api/dep-map/node/:id` | `dep.report(id)` |
| `GET /api/dep-map/prereq/:id?depth=3` | `dep.prerequisites(id, { depth })` |
| `GET /api/dep-map/path?from=&to=` | `dep.path(from, to)` |
| `GET /api/dep-map/plan/:id?known=a,b` | `dep.learningPlan(known, id)` |

### 3.4 网页深链

```text
/dep-map/index.html#/mathematics/math.ms.integer-div-calc
```

`#/<subject>/<nodeId>` 会打开对应学科并选中节点，便于在文档、IM 或课程资料里直接引用某个知识点。

---

## 4. 意图 → 调用映射

| 用户可能这样问 | 应该调用 | 关键返回 |
| --- | --- | --- |
| "学 X 之前要会什么？" | `prereq X --depth 3` | 前置列表 + depth + required/helpful |
| "X 最直接的前置是什么？" | `node X` | 直接前置（depth 1） |
| "学完 X 能学什么？" | `dependents X` | 后继列表 |
| "从 A 到 B 怎么学？" | `path A B` | 有序节点链 |
| "我会 A、B，学 C 还缺什么？" | `plan C --known "A,B"` | 缺失清单 + 学习顺序 |
| "最该先补哪个基础？" | `critical` | 影响面最大的基础节点 |
| "X 是什么？" | `node X` | 说明 + 前置 + 后继 |
| "有没有讲 X 的知识点？" | `search X` | 候选列表 |
| "这张图可靠吗？" | `validate` / `stats` | 环、孤立、规模 |
| "X 和 Y 的共同前置？" | JS `commonPrerequisites([x,y])` | 共同基础 |

---

## 5. 语法：怎么写/改地图

### 5.1 新增一个知识点

```yaml
nodes:
  - id: math.ms.fraction-div
    name: 分数除法
    type: skill
    domain: mathematics
    level: elementary
    description: |
      会计算分数除法，理解「除以一个分数等于乘它的倒数」。
```

`id` 命名约定（与现有数据一致）：

```text
<学科前缀>.<学段>.<主题>.<概念>
math.ms.integer-div-calc
phys.hs.kinematics.acceleration
chem.ms.solution.mass-fraction
bio.hs.genetics.dna-structure
```

学段缩写：`elementary` / `middle-school` / `high-school`。**不要根据 id 前缀判断学段**：数学的 `math.ms.*` 同时包含小学与初中节点，物理的 `phys.ms.*` 是初中、`phys.hs.*` 是高中。学段只认 `level` 字段。

### 5.2 新增一条依赖

```yaml
edges:
  - from: math.ms.fraction-basic
    to: math.ms.fraction-div
    type: required
    required_level: understand
```

读作：学「分数除法」需要先「理解」「分数基本概念」。

### 5.3 选择 required 还是 helpful

| 场景 | 用哪个 |
| --- | --- |
| 不学它就不能理解目标 | `required` |
| 学了更容易理解，但不是必须 | `helpful` |
| 两个知识点互相促进、适合同期学 | `helpful` |

`required` 入度建议不超过 6（`scripts/kg-lint.mjs` 的 R1 规则）；超过通常意味着该拆成更细的中间节点。

### 5.4 写完后必须做

```bash
node dep-map/scripts/build.mjs      # 重新编译，会做结构校验
node dep-map/scripts/query.mjs validate
```

有环会直接构建失败；悬空边、重复边会被丢弃并写进 `issues`，不要忽略。

---

### 5.5 用网页编辑并导出

不改源文件也能改图：

```text
打开 dep-map/dist/index.html
  → 右上角「编辑」
  → 新建/改名/拖拽连边/删除
  → 「导出 YAML」得到当前学科的 yaml
  → 替换 knowledge/<学科>/<文件>.yaml
  → node dep-map/scripts/build.mjs 重新构建
```

约束：

- 静态页面**不写服务器**：导出前的改动只在浏览器里（自动存本地草稿，刷新可恢复）。
- 编辑模式会拦下环、重复边、自环、重复 id；导出前也可以再跑 `validate`。
- 导出 YAML 时 `domain` 写的是节点的 `subject`，因为源文件靠目录归属学科。
- 「导出 JSON」是完整的 `dep-map/v1`，可以直接给第三方或 AI 使用，不需要再构建。

---

## 6. 输出约定（让 AI 回答稳定）

1. **先结论后依据**：
   ```text
   可以学，但还缺 3 个必需前置。最先补「整数乘法含义」。
   ```
2. **引用节点带 id**，避免同名歧义：
   ```text
   整数除法计算（math.ms.integer-div-calc）
   ```
3. **区分必需与建议**：
   ```text
   必需：九九乘法表；建议同期学：整数乘法含义（helpful）
   ```
4. **给学习顺序时用有序列表**，从最基础到目标，不要按字母或随机顺序。
5. **数据不足时明确说**：
   ```text
   地图里没有「矩阵」这个节点，无法判断它的前置。
   ```
6. **不要用地图外的常识补边**。地图是事实来源，LLM 负责教学表达。

推荐模板：

```markdown
## 结论
学「目标」之前，还缺 N 个必需前置。

## 学习顺序
1. 基础 A（id）— 深度 3
2. 基础 B（id）— 深度 2
3. 目标（id）

## 说明
- 必需：A、B
- 建议一起学：C（helpful，不是硬门槛）
```

---

## 7. 完整示例

### 例 1：学「分数除法」前要会什么

```bash
node dep-map/scripts/query.mjs prereq 分数除法 --depth 2
```

输出（节选）：

```text
# 「分数除法」的前置知识（深度 ≤ 2）：9 个

- 分数乘法（math.ms.fraction-mul，技能 / 小学 / 数学） ｜ 深度 1 ｜ 必需
- 整数除法计算（math.ms.integer-div-calc，技能 / 小学 / 数学） ｜ 深度 1 ｜ 必需
- 倒数（math.ms.reciprocal，概念 / 小学 / 数学） ｜ 深度 1 ｜ 必需
- 分数基本概念（math.ms.fraction-basic，概念 / 小学 / 数学） ｜ 深度 2 ｜ 必需
- 约分（math.ms.fraction-reduce，技能 / 小学 / 数学） ｜ 深度 2 ｜ 必需
- 整数除法含义（math.ms.integer-div-meaning，概念 / 小学 / 数学） ｜ 深度 2 ｜ 必需
- 整数乘法计算（math.ms.integer-mul-calc，技能 / 小学 / 数学） ｜ 深度 2 ｜ 必需
- 整数减法计算（math.ms.integer-sub-calc，技能 / 小学 / 数学） ｜ 深度 2 ｜ 必需
- 九九乘法表（math.ms.multiplication-table，技能 / 小学 / 数学） ｜ 深度 2 ｜ 必需
```

注意：`分数除法` 有 3 个直接前置（分数乘法、整数除法计算、倒数），其余是深度 2 的间接前置。

### 例 2：已有基础，学目标还缺什么

```bash
node dep-map/scripts/query.mjs plan 整数除法计算 --known "数数,整数概念"
```

输出（节选）：

```text
- 必需前置共 12 个，已具备 2 个，还缺 10 个

1. 物体的辨别与分类（深度 5）
2. 数的组成与分解（深度 3）
3. 整数加法含义（深度 2）
...
11. 整数除法计算（目标）
```

### 例 3：两点之间有没有学习路径

```bash
node dep-map/scripts/query.mjs path 数数 整数除法计算
```

```text
# 学习路径：数数 → 整数除法计算（4 步 / 5 个节点）

1. 数数（math.ms.counting）
2. 整数概念（math.ms.integer-concept）
3. 整数加法含义（math.ms.integer-add-meaning）
4. 九九乘法表（math.ms.multiplication-table）
5. 整数除法计算（math.ms.integer-div-calc）
```

无通路时会明确返回 `found: false`，并列出目标的必需前置，不会编造路径。

### 例 4：名称有歧义

```bash
node dep-map/scripts/query.mjs node 分数 --json
```

```json
{
  "ok": false,
  "error": "AMBIGUOUS",
  "query": "分数",
  "candidates": [
    { "id": "chem.ms.solution.mass-fraction", "name": "会计算溶质质量分数", "subject": "chemistry", "level": "middle-school" },
    { "id": "math.ms.decimal-fraction-convert", "name": "小数与分数互化", "subject": "mathematics", "level": "elementary" },
    { "id": "math.ms.equivalent-fractions", "name": "等值分数", "subject": "mathematics", "level": "elementary" }
  ]
}
```

正确做法：把候选给用户选，或改用完整 ID。

---

## 8. 错误与边界

| 情况 | 表现 | 处理 |
| --- | --- | --- |
| 名称查不到 | `NOT_FOUND`，退出码 2 | 先 `search` 近似词 |
| 名称多义 | `AMBIGUOUS` + 候选 | 让用户选，或用 ID |
| 两点无通路 | `path` 返回 `found:false` | 解释二者无依赖，列出目标前置 |
| 目标是基础节点 | `prereq` 返回空 | 说明「它没有前置」 |
| 数据有环 | `validate` 失败，构建中止 | 修 YAML，不能忽略 |
| schema 不匹配 | `createDepMap` 抛错 | 用匹配版本的查看器 |
| 跨学科引用 | 节点 `subject` 与当前学科不同 | 正常现象，不要当成数据错误 |

---

## 9. 版本与兼容

- 当前契约：`dep-map/v1`
- 兼容策略：字段只增不改；新增枚举值不破坏旧读取方
- 破坏性变更（改名、改语义、改方向）必须升到 `dep-map/v2`，并同步更新本文件与 `README.md`
- 读取方应检查 `schema` 字段，不匹配时拒绝解析，而不是猜测

### 变更记录

| 版本 | 日期 | 说明 |
| --- | --- | --- |
| v1 | 2026-11-23 | 首个版本：DAG 数据、CLI/JS 查询、静态网页 |
