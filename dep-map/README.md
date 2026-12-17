# 前置依赖地图分析

把软件内置的**学习知识依赖图**（`knowledge/<学科>/*.yaml`）编译成一个**可以单独发布**的只读分析网页，并附带一套查询接口，供人、程序和 AI 使用。

- 网页：`dep-map/dist/index.html`（零后端、零外链，可直接双击打开或上传到任意静态托管）
- 数据：`dep-map/data/graph.json`（`dep-map/v1` 契约，618 个知识点 / 1158 条依赖）
- 接口：`dep-map/scripts/query.mjs`（CLI）+ `dep-map/viewer/core/depmap-core.js`（JS 库）
- AI 规范：见 [AI-GUIDE.md](./AI-GUIDE.md)

---

## 1. 依赖地图是什么

它回答一个确定性的问题：

> 学习 X 之前，需要先掌握什么？

结构是**有向无环图（DAG）**：

```text
数数 → 整数概念 → 整数加法含义 → 九九乘法表 → 整数除法计算
```

- 节点（Node）= 一个可以独立学习或验证的知识点（概念 / 技能 / 经验）
- 边（Edge）= 前置关系，**方向固定**：`from` 是前置，`to` 是目标

```yaml
- from: math.ms.counting      # 前置
  to: math.ms.integer-concept # 目标
  type: required              # required 必需 / helpful 建议一起学
  required_level: understand  # 需要的掌握程度
```

这条边读作：**学「整数概念」之前，要先会「数数」，至少达到「理解」**。

### 为什么不让 AI 自己判断

不同模型、不同上下文对"谁是谁的前置"判断不稳定，也容易漏掉底层知识。所以职责被拆开：

| 谁 | 负责什么 |
| --- | --- |
| 依赖地图 | 什么知识依赖什么知识（确定性事实） |
| 学生模型 / 掌握标记 | 学生已经会什么 |
| LLM | 怎么讲、举什么例子、出什么题 |

地图是事实来源，LLM 通过查询接口使用它，不自行猜测。

---

## 2. 数据说明

### 2.1 来源与规模

源文件在仓库根目录，按学科分目录：

```text
knowledge/
├── mathematics/mathematics.yaml   248 节点 / 428 边
├── physics/physics.yaml           164 节点 / 331 边
├── chemistry/chemistry.yaml       115 节点 / 240 边
└── biology/biology.yaml            91 节点 / 159 边
```

编译后（跨学科边合并去重）：

| 指标 | 值 |
| --- | ---: |
| 知识点 | 618 |
| 依赖边 | 1158（必需 1008 / 建议 150） |
| 学科 | 4 |
| 跨学科边 | 116 |
| 基础节点（无前置） | 24 |
| 末端节点（无后继） | 179 |
| 最大依赖深度 | 31 |
| 环 | 0 |
| 孤立节点 | 1（物体的辨别与分类，可独立查询） |

### 2.2 节点字段

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | string | 全局唯一。新增 ID 用小写字母与单个短横线，如 `math-ms-decimal-add-sub`；历史内置 ID 保留点号。 |
| `name` | string | 中文名，用于展示与检索 |
| `type` | `concept` \| `skill` \| `experience` | 概念 / 技能 / 经验型（凭日常经验即可获得，允许无前置） |
| `subject` | string | 所属学科，按**文件目录**归属（不是 `domain` 字段） |
| `level` | `elementary` \| `middle-school` \| `high-school` \| `unknown` | 学段 |
| `description` | string | 一句话说明「学它意味着会什么」 |

### 2.3 边字段

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `from` | string | **前置**知识点的 id |
| `to` | string | **目标**知识点的 id |
| `type` | `required` \| `helpful` | 必需前置 / 建议一起学（不是硬门槛） |
| `required_level` | `introduced` \| `understand` \| `practice` \| `fluent` \| null | 需要达到的掌握程度 |

### 2.4 三个容易踩的坑

1. **方向**：`from` 是前置，不是"依赖方"。写反会让整张图反向（曾真实发生过）。
2. **`subject` 不看 `domain`**：历史数据里生物/化学文件有 `domain: mathematics` 的节点，那只是录入误差；学科以文件目录为准。
3. **`helpful` 不是必需**：做"还缺什么"计算时默认只走 `required`，否则会把"建议一起学"误判成硬缺口。

---

## 3. 网页功能

页面标题：**前置依赖地图分析**。默认是**只读浏览模式**，点右上角「编辑」解锁编辑。

### 浏览模式（默认，适合对外发布）

**地图视图**

- 分层 DAG 布局：从左到右按依赖深度排列，越靠左越基础
- 缩放 / 拖拽 / 适应窗口
- 点击节点：右侧显示说明、直接前置、直接后继、3 层内间接前置、影响面
- 双击节点：聚焦它的完整上下游闭包（只显示相关节点）
- 聚焦的行为：以该节点为中心重排闭包——**直接前置在左、直接后继在右**，各相邻一列；顶部显示「上游 N · 下游 M」。直接上下游一定可见，更远的后续拖动查看，或点「适应」一次看全闭包；退出聚焦会回到原来的视图位置
- 画布左上角操作条：选中节点后出现「聚焦」；聚焦后出现「退出聚焦」
- 右键菜单：聚焦、居中、标记已掌握、复制节点报告
- 节点可自由拖动位置（只影响本地视图，不改数据，位置存 localStorage）
- 搜索：按名称、ID、描述过滤；命中唯一时自动定位
- 学科 Tab + 学段筛选；切换学科时，跨学科引用的外部节点以虚线显示，不会丢边
- 掌握标记：把节点标为「已掌握」，存在浏览器本地，图上变绿
- 选中节点后，「从当前进度出发」会算出还缺哪些必需前置，并按学习顺序排列

**分析视图**

- 数据概览：节点、边、跨学科边、根/末端节点、最大深度、环
- 关键基础节点：按**传递后继数**排序，补它们收益最大
- 学科与学段分布、已掌握进度
- 学习路径分析：输入起点和终点，给出有向最短路径；没有通路时解释原因
- 数据质量：环检测、孤立节点、构建期告警
- 「如何读这张地图」：方向、颜色、线型的说明

### 编辑模式（点右上角「编辑」）

对齐主应用的「内置依赖树」编辑器，用来在浏览器里维护依赖图：

| 功能 | 操作 |
| --- | --- |
| 新建节点 | 编辑条「＋ 新建知识点」或 `Insert`，自动生成项目规范 ID，直接输入名称 |
| 改名 | 双击节点，或 `F2`，或右键「重命名」 |
| 改类型 / 学段 / 描述 | 右侧详情面板的「编辑节点」表单（失焦或回车保存） |
| 删除节点 | 选中后 `Delete`，或右键「删除节点」；会提示连带删除多少条依赖 |
| 新建依赖 | 从节点右侧的圆点拖到目标节点；或在详情面板「添加依赖」里选择方向与类型 |
| 改依赖类型 | 右键依赖边，或选中边后在详情里切换「必需 / 建议」 |
| 删除依赖 | 选中边后 `Delete`，或右键「删除这条依赖」 |
| 改依赖边类型 | 右键边 → 必需前置 / 建议一起学 |
| 复制节点 | `Ctrl+C` / `Ctrl+V`，或右键「复制节点」（位置自动偏移） |
| 复制并拖动 | 按住 `Alt` 拖动节点，直接拖出一个副本 |
| 收起详情面板 | 画布右上角「详情」按钮，给依赖图腾出更多横向空间 |
| 撤销 / 重做 | `Ctrl+Z` / `Ctrl+Y`，或编辑条按钮（最多 60 步） |
| 导入 | 编辑条「导入」，支持 YAML / JSON；导入即替换当前地图 |
| 导出 YAML | 按当前学科导出，可直接替换 `knowledge/<学科>/*.yaml` |
| 导出 JSON | 导出完整 `dep-map/v1`，含 stats / subjects / labels |
| 放弃修改 | 恢复初始数据并清除本地草稿 |
| 定位调整 | 拖动节点即可，位置存在浏览器本地，不进 YAML |

编辑时的安全约束：

- 新建和复制节点使用小写字母、短横线分隔的 ID；导入的现有知识点 ID（如 `math.ms.*`）保持原样
- 建边前会做环检测，成环直接拒绝
- 重复边、自环、悬空边、重复 ID 都会被拦下
- 编辑条实时显示「已修改 / 有个结构问题」
- 修改会自动存本地草稿（`depmap.draft.v1`），刷新后询问是否恢复

> 静态网页**不会直接写回** `knowledge/` 源文件。编辑完点「导出 YAML」，用下载的文件替换源文件，再重新构建即可。若部署在有写接口的环境，也可以把导出的 JSON 交给后端保存。

### 导出与分享

- 「导出报告」生成 Markdown（下载 + 复制）：选中节点时导出该节点报告，否则导出全局分析
- 地址栏可深链：`#/mathematics/math.ms.integer-div-calc`，直接打开并定位节点
- 页面不依赖网络、不加载任何第三方脚本、不上传任何数据

### 快捷键

| 键 | 作用 |
| --- | --- |
| `/` | 聚焦搜索框 |
| `F` | 聚焦 / 退出聚焦选中节点 |
| `F2` | 重命名（编辑模式） |
| `Insert` | 新建知识点（编辑模式） |
| `Delete` / `Backspace` | 删除选中的依赖边或节点（编辑模式） |
| `Ctrl/Cmd + Z` / `Y` | 撤销 / 重做 |
| `Ctrl/Cmd + C` / `V` | 复制 / 粘贴节点（编辑模式） |
| `Alt` + 拖动节点 | 复制一个节点并直接拖动（编辑模式） |
| `Ctrl/Cmd + S` | 导出 YAML（编辑模式） |
| `Esc` | 关闭菜单 / 取消改名 / 退出聚焦 / 清空选中 |

## 4. 构建

### 4.1 全量构建

```bash
node dep-map/scripts/build.mjs
```

产物：

```text
dep-map/
├── data/graph.json          # 规范数据（给接口 / AI / 第三方）
└── dist/                    # 发布目录
    ├── index.html
    ├── styles.css
    ├── app.js
    ├── core/depmap-core.js
    ├── graph.js             # 数据内联（file:// 直接打开用）
    └── graph.json           # 同一份数据的标准 JSON
```

为什么有 `graph.js` 和 `graph.json` 两份：`file://` 下浏览器会拦截 `fetch()` 加载本地 JSON，所以页面优先从 `graph.js` 取全局变量；`graph.json` 保留给程序、AI 和 HTTP 读取。两者内容一致，都由构建脚本生成，不要手改。

### 4.2 常用参数

```bash
# 只打某个学科
node dep-map/scripts/build.mjs --subject mathematics

# 从单个 yaml 构建（适合只发布一张小图）
node dep-map/scripts/build.mjs --input knowledge/physics/physics.yaml --out ../physics-map

# 额外生成自包含单文件 HTML（CSS/JS/数据/YAML 解析全部内联，约 520 KB）
node dep-map/scripts/build.mjs --single-file
# → dep-map/dist/dep-map.single.html

# 自定义页面标题 / 数据输出位置
node dep-map/scripts/build.mjs --title "初中数学前置地图" --data /tmp/graph.json
```

### 4.3 校验与退出码

构建时自动执行：

- 节点 id 重复
- 边两端不存在（悬空边）
- 自环
- 有向环（硬错误，直接中止）
- 重复边
- 缺 `name` / `type`

`0` = 成功（可能有警告），`1` = 硬错误。告警会写进 `graph.json` 的 `issues` 字段，并显示在网页的「数据质量」卡片里。

### 4.4 本地预览

```bash
node dep-map/scripts/serve.mjs          # http://127.0.0.1:4173
node dep-map/scripts/serve.mjs --port 8080
```

### 4.5 更新数据

```bash
# 1. 改 knowledge/<学科>/*.yaml
# 2. 重新编译
node dep-map/scripts/build.mjs
# 3. 校验（可选，独立命令）
node dep-map/scripts/query.mjs validate
```

`dep-map/data/graph.json` 是构建产物，建议一起提交，方便 AI 和第三方直接读取；`dep-map/dist/` 可以不入库，发布时再构建。

---

## 5. 发布

### 方式一：静态目录（推荐）

把整个 `dep-map/dist/` 上传到任意静态托管：Nginx、对象存储、GitHub Pages、内网文件服务器都行。

```nginx
location /dep-map/ {
    alias /srv/dep-map/dist/;
    index index.html;
    # graph.js / graph.json 建议带版本或短缓存，方便更新
}
```

页面用相对路径引用资源，放在子目录（如 `/maps/math/`）也能正常工作。

### 方式二：单文件

```bash
node dep-map/scripts/build.mjs --single-file
```

把 `dep-map/dist/dep-map.single.html` 直接发给别人，双击即可打开，不需要服务器、不需要联网。适合发给同事、附在文档里、放进课程资料包。

### 方式三：嵌入现有站点

```html
<iframe src="/dep-map/index.html" style="width:100%;height:86vh;border:0"></iframe>
```

或者只嵌入数据与查询能力，自己画 UI —— 见 `AI-GUIDE.md` 的 JS API 部分。

### 发布边界

- 默认是只读浏览；点「编辑」后可在本页修改，但**只存在浏览器里**，必须「导出 YAML」才能落盘。
- 对外发布建议只发只读版：不主动提示编辑入口，或把 `#btnEditMode` 隐藏。
- 没有后端、没有账号、没有埋点；掌握标记、节点位置、编辑草稿都只存在访问者自己的浏览器里。
- 如果要公开到互联网，请确认知识库内容本身可以公开。

---

## 6. 目录结构

```text
dep-map/
├── README.md                 # 本文（地图说明 + 使用 + 发布）
├── AI-GUIDE.md               # API 规范 + 给 AI 的系统提示词
├── data/graph.json           # 构建产物：规范数据
├── viewer/                   # 网页源码（无框架、无运行时依赖）
│   ├── index.html
│   ├── styles.css
│   ├── app.js                # 浏览 + 编辑交互
│   ├── core/
│   │   ├── depmap-core.js    # 纯查询内核（浏览器 / Node 通用）
│   │   └── graph-store.js    # 可编辑数据层 + 撤销栈 + 校验
│   └── vendor/yaml.js        # 打包好的 YAML 解析/序列化（编辑模式用）
├── scripts/
│   ├── build.mjs             # YAML → graph.json + dist
│   ├── query.mjs             # CLI 查询接口
│   └── serve.mjs             # 本地预览
└── dist/                     # 发布产物（可重新生成）
```

---

## 7. 已知限制

- **深层图需要平移**：最大深度 28 层，整图缩略后文字不可读，首屏从最基础的一列开始，点「适应」可看全貌。
- **布局是分层列，不是力导向**：同一列内按重心排序减少交叉，但不保证零交叉。
- **编辑不自动落盘**：静态页面写不了服务器文件，必须导出 YAML 后替换源文件；编辑草稿、掌握标记、节点位置都只在本机浏览器。
- **同一时间只编辑一张图**：导入会替换当前地图，不支持多文件同时打开（源文件的学科归属靠目录，导出时按学科分文件）。
- **掌握标记不跨设备**：存 localStorage，换浏览器/设备不共享。
- **构建脚本依赖 `yaml` 包**：使用仓库根 `node_modules` 里已有的依赖，不需要额外安装。
