---
name: prereq-dependency-repair
description: This skill should be used when the user wants to FIX or REPAIR a knowledge graph's prerequisite/dependency relations after they have been found wrong — for example "修复依赖关系", "把这个知识点的前置补上", "审核出来的问题怎么修", "帮我改这个依赖图", "add the missing prerequisite edges", "repair this dependency graph", "这个节点缺前置怎么补", "把审核结果落地成边的修改". It should also trigger when an audit has produced a list of missing/questionable edges and the user wants them turned into concrete node/edge edits. Use it together with prereq-dependency-audit (that one finds problems, this one decides and applies the fix). Trigger even if the user only says something like "那就补上吧" in a context where dependency problems were just identified.
allowed-tools: Read, Write, Edit, Grep, Glob, Bash
---

# 依赖关系修复（把审核结论落成边的修改）

给定一个节点的审核结论，决定**改什么**并落地成 `nodes` / `edges` 的具体修改。

## 三种可做的修改

| 修改 | 何时用 |
|---|---|
| **补 `required` 边** | 没有它**学不会**目标（移除测试不通过） |
| **补 `helpful` 边** | 见下方 §2——有两种含义，别混 |
| **改已有边的类型 / 删边 / 反向** | 该边其实不必要、被错标、或方向反了 |

## §1 缺前置：补 `required`

判据：**不会它，学生学不会目标**（移除测试不通过）。

写边时遵守图的契约：**`from` = 前置，`to` = 目标**。

## §2 缺前置但**不是必需**：补 `helpful`（**两种不同含义，都要用**）

`helpful` 表达"**有关系但不是硬前置**"，具体分两类：

### 2a. 经验型前置——"先有点生活经验，学起来才不悬空"

**场景**：这个知识点不是凭日常经验就能直接获得的（所以不能零前置），
但确实**找不到硬性的 `required` 前置**——它缺的是"**经验依托**"。

**做法**：不要硬塞一个 `required`，而是：
1. **建一个 `experience` 类型的节点**（节点 `type: "experience"`），
   名字写成**可凭日常经验获得**的那件事（而不是学科术语）
2. 连一条 **`helpful`** 边指向目标

**规则**：
- `experience` 节点**允许没有前置**（它凭日常经验即可获得）——这是它存在的意义
- 它与目标之间**必须是 `helpful`，不能是 `required`**：
  缺了它学生仍能学会（教师可以直接讲），但**有它理解会扎实得多**
- 一个抽象节点不必强行找 `required`；**给一条经验型 `helpful` 往往比硬造必需要诚实**

### 2b. 互相促进——"两个知识点一起学会相互印证"

**场景**：A 和 B **谁都不是谁的硬前置**（分开也能各自学），
但**同期学习会相互促进、相互解释**。

**做法**：连 **`helpful`** 边（方向选"哪个更适合先出现"的那个 →
如果确实对等，任选一个方向并在 `required_level`/描述里说明是双向促进即可）。

**注意**：这类边**不能**写成 `required`——一旦写成必需要，
学习顺序就会被错误地锁死（本来可以并行的知识变成串行，而且可能出现环）。

## §3 修已有的边

| 症状 | 处理 |
|---|---|
| `required` 但其实不必要（移除测试通过） | 降为 `helpful`；**若连"有帮助"都算不上，删掉** |
| `helpful` 但其实必需（没有它学不会） | **升为 `required`**（漏标会让工具漏告前置，学生按清单学完仍学不会） |
| 方向反了 | **反向**（`from`/`to` 互换） |
| 指向不存在的节点 | 删掉（悬空边会被静默忽略，留着只会误导） |

## §4 落地时的硬约束（不遵守会破坏图）

1. **边方向**：`from` = 前置，`to` = 目标。改边后**必须用一个无争议的例子复核目测方向**。
2. **节点 id 全局唯一**，用既有前缀约定（如 `<学科>.<学段>.<族>.<名>`）。
3. **不能造环**：加边前检查目标是否已是前置的祖先（反了就会成环）。**加完必须跑校验**。
4. **`experience` 节点也要给 `id` / `name` / `type` / `description`**，
   描述写成"日常能做到什么"，不要写成学科定义。
5. **改完必须校验**（见 §5），不要靠肉眼。

## §5 改完必跑（缺一不可）

```bash
# 结构合法性（schema / id / 悬空边 / 环）
node --import tsx packages/backend/scripts/validate-knowledge.ts

# 方向回归基线（含"必需边不得被错标成 helpful"）
npx tsx --test packages/backend/src/services/knowledge-golden-pairs.test.ts

# 依赖知识工具的其它测试
npx tsx --test packages/backend/src/services/builtin-knowledge-service.test.ts
```

**若方向或必需性被改动**，把该边**补进金标准清单**（`knowledge-golden-pairs.ts`），
让它今后被删/被改反向/被降级时 CI 立刻变红。

## §6 一次只修一个节点（迭代式）

**逐个节点审核 → 立刻修 → 立刻校验**，不要攒一大批再一起改。
理由：
- 攒着改一旦出环/出错，很难定位是哪条边引起的
- 逐点修能立刻在下一次审核里看到效果，形成反馈回路
