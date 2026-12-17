# 插入节点编辑被 poller 覆盖 + 双击语义冲突

> **文档状态：✅ 已修复**（Bug 1-3 于 2026-07-14，Bug 4 于 2026-07-15）
> 关联功能设计：[手动插入子节点与原地编辑设计](../UI功能设计/手动插入子节点与原地编辑设计.md)
> 关联代码：[KnowledgeMap.tsx](../../packages/frontend/src/components/KnowledgeMap/KnowledgeMap.tsx)、[inline-edit.ts](../../packages/frontend/src/components/KnowledgeMap/inline-edit.ts)
> 关联测试：[insert-edit-wiped-by-poller.spec.ts](../../packages/frontend/e2e/insert-edit-wiped-by-poller.spec.ts)、[insert-stale-reappear.spec.ts](../../packages/frontend/e2e/insert-stale-reappear.spec.ts)、[insert-node-flows.spec.ts](../../packages/frontend/e2e/insert-node-flows.spec.ts)（用例 10 复现并守护此 bug）

## 问题现象

功能实现（commit `1131dfc`）后手动测试，两个现象：

**现象 A**：点 Insert 插入节点，输入文字改名，按 Enter 后约 2-3 秒，后台的默认名「新节点」又冒出来，和改后的名字一起显示。

**现象 B**：点 Insert 插入节点后立刻打字，约 2-3 秒后「新节点」出现在背景，覆盖正在输入的内容。

用户的关键判断：「编辑节点是临时的内存状态，后台的数据后面估计显示还是新节点……大概等二到三秒才把背景新节点显示出来……我们是否考虑了后台在 poll 数据？」

这个判断直接命中根因方向。

## 根因总览

三个 bug 都源于同一个设计盲点：**编辑是节点粒度以下的瞬态内存状态，但地图的数据流（poller → loadData → D3 重渲染）没有意识到这个瞬态的存在**。

```
Insert → apiAddNode(后台写「新节点」+ bumpRevision) → 前端进编辑态(内存里打字)
                                                          ↑ 纯前端内存，后台不知道
        ←── 3 秒后 poller 检测 revision 变 ── refreshMap ── loadData ── 拉后台「新节点」
                                                          ↓ D3 重渲染
                                              input 被冲掉，label 恢复成后台的「新节点」
```

具体拆成三个独立的 bug，逐个定位。

---

## Bug 1：编辑期间 poller 触发的 loadData 覆盖编辑态

### 定位过程

**第一步：确认 backend 没崩。** 用户怀疑「backend 估计崩溃了」，先查 `lsof -ti:3001` + `curl /api/health` → backend 活着，200。日志里没有 error。排除 backend 崩溃。

**第二步：用户的 poller 假设。** 用户提示「我们是否考虑了后台在 poll 数据」「记录一下 http 请求日志」。这指向前端有个定时器在拉后台数据。

**第三步：写 E2E 复现 + 记录所有 `/api/map` 请求时间戳。** 关键——不能靠猜，要可复现。写 `insert-edit-wiped-by-poller.spec.ts`：Insert 后**不按 Enter**，保持编辑态，每 200ms 采样一次，断言 5 秒内编辑器不被 wipe、无 stale「新节点」label。

跑测试，失败信息直接证实假设：

```
mapFetches = [
  "...49.377 POST /api/map/.../nodes",        ← Insert 创建（bumpRevision）
  "...49.393 GET /api/map/...",                ← loadData 拉回
  "...52.501 GET /api/map/.../revision",       ← 3 秒后 poller 检测 revision
  "...52.515 GET /api/map/..."                 ← poller 触发 loadData，拉后台「新节点」
]
stale 新节点 label resurrected at sample #15 (t≈3000ms)
```

t≈3000ms 正好是 poller 周期。**poller 检测到 Insert 时 bump 的 revision，触发 refreshMap → loadData → 拉后台「新节点」→ D3 重渲染 → 覆盖编辑态**。

### 修复

在 [KnowledgeMap.tsx](../../packages/frontend/src/components/KnowledgeMap/KnowledgeMap.tsx) 的 `loadData` 开头加守卫——编辑中（`inlineEditRef.current` 存在）就跳过这次 reload：

```ts
const loadData = useCallback(async () => {
  // 编辑中跳过 poller 触发的 reload；编辑结束的 save/cancel 路径自己会调 loadData
  if (inlineEditRef.current) return;
  ...
```

为什么用 `inlineEditRef` 而非 `editingNodeIdRef`：`inlineEditRef` 是「editor handle 是否存在」的总开关，语义最准；`editingNodeIdRef` 只标记哪个节点在编辑，但 editor 可能还没挂载（见 Bug 3）。

### 验证

E2E 的 mapFetches 显示 poller 在 3 秒、6 秒仍发 `GET revision`，但**不再触发 loadData 重渲染**（守卫生效），编辑器存活 5 秒，无 stale「新节点」。

---

## Bug 2：Insert 后到编辑器挂载之间，label「新节点」短暂可见

### 定位过程

修了 Bug 1 后 E2E 仍在 sample #0（t≈200ms）失败，不是 3 秒。说明还有个**比 poller 更早**的窗口期。

用诊断脚本抓 DOM 现场：`editorMounted:true, inputValue:"jjjj", labels:[{t:"新节点", d:"", h:14}]`——编辑器 input 在（值是「jjjj」），但 label「新节点」也可见（display 不是 none）。

加 `[DEBUG-ENTER]`/`[DEBUG-UPDATE]` 日志追踪 `editingNodeIdRef` 时序，发现：

```
handleInsertChild 顺序：
  1. apiAddNode
  2. await loadData()         ← D3 enter 创建 new-node label「新节点」
                               ← 此时 editingNodeIdRef 还是 null！enter 守卫 isEditing=false
                               ← label 以「可见」状态创建
  3. beginEditNode            ← 才设 editingNodeIdRef + 下一帧 beginInlineEdit 隐藏 label
                               ← 隐藏发生在 loadData 之后一帧
```

enter 分支有守卫 `isEditing = (editingNodeIdRef.current === d.data.id)`，但 loadData 触发 enter 时 `editingNodeIdRef` 还没被设置（beginEditNode 在 loadData 之后）——label 先以可见状态创建，要等下一帧 beginInlineEdit 才隐藏。**这个窗口期就是 sample #0 撞上的「新节点」可见**。

### 修复

在 [KnowledgeMap.tsx](../../packages/frontend/src/components/KnowledgeMap/KnowledgeMap.tsx) 的 `handleInsertChild` 里，**在 loadData 之前**就 pre-mark：

```ts
await apiAddNode(...);
editingNodeIdRef.current = tempId;   ← loadData 之前就设，让 enter 分支第一帧就隐藏 label
await loadData();
...
beginEditNode(...);
```

这样 D3 enter 分支从第一帧起 `isEditing=true`，label 直接以 hidden 创建，无窗口期。

---

## Bug 3：修 Bug 1/2 引入的回归——双击语义冲突，22 个旧测试失败

### 定位过程

修完 Bug 1/2 跑 frontend 单元测试，**22 个 cross-func 测试失败**（a6/b1/e1/view-state 等），都是「粘贴/导入后展开节点不可见」。

用 `git stash` 验证：stash 掉我的改动跑基线 → a6 全绿。确认是我的改动引入的回归。

缩小范围：失败的测试都用了 `fireEvent.dblClick(mathNode)` 来**聚焦**节点（旧双击语义）。但 commit `1131dfc` 把 nodeEnter `<g>` 的 dblclick 改成了「聚焦 + 编辑」。

加日志追踪 `inlineEditRef` 何时被设置：

```
dblclick math → beginEditNode(math) → inlineEditRef SET nodeId=math
                                          ↓
                          Bug 1 的 loadData 守卫把后续 paste 的 loadData 全 skip
                                          ↓
                          数据没刷新 → clone 节点不可见
```

旧测试的 dblClick(math) 意外触发了 `beginEditNode(math)`，设置了 `inlineEditRef`，于是 Bug 1 的守卫把 paste 的 loadData 全 skip 了——数据没刷新，clone 节点不可见。

### 修复

把双击编辑从「整个节点 g」收窄到「`.node-label` 文字」上：

- nodeEnter `<g>` 的 dblclick **回退为只聚焦**（保留旧语义，旧测试不破坏）
- label 的 `pointer-events` 从 `none` 改 `auto`，并在 label 上绑 `click`（转发选中）+ `dblclick`（进编辑，`stopPropagation` 不冒泡到 g 的聚焦）

这样：**双击文字 = 编辑，双击节点其他区域 = 聚焦**。既满足用户需求，又兼容旧测试（旧测试 dblClick(math) 现在只聚焦不编辑，`inlineEditRef` 不被误设，Bug 1 守卫不误伤）。

---

## 教训总结

### 1. 节点粒度以下的瞬态，必须被数据流显式感知

「正在编辑某节点的 label」是一个**瞬态内存状态**，不属于后台数据。但地图的数据流（poller → loadData → D3 重渲染）原本对所有节点一视同仁。引入编辑态后，必须让数据流在编辑期间**绕过**被编辑的节点——否则后台的旧数据会覆盖前端的新输入。

通用模式：**任何「前端有比后台更新的瞬态」时，reload 要么跳过、要么 merge 而非覆盖**。本项目用「编辑中跳过 loadData」最简单。

### 2. ref 时序：守卫依赖的 ref 必须在被守卫操作之前设置

Bug 2 的根因是 `editingNodeIdRef` 在 loadData **之后**才设。守卫依赖的 ref（标记「正在编辑」）必须在被守卫操作（loadData 触发的 D3 渲染）**之前**就位，否则第一帧渲染会漏过守卫。

### 3. 事件收窄：双击这种「整元素级」事件，新语义最好绑到子元素

把「编辑」这个新语义绑在 nodeEnter `<g>` 的 dblclick 上，会和旧测试的「dblClick 聚焦」冲突。绑到子元素（`.node-label`）+ stopPropagation，让新旧语义在 DOM 层级上隔离，互不影响。

### 4. E2E 是验证「真实浏览器时序」的唯一手段

jsdom 无法证明：foreignObject input 真的 mount、poller 3 秒后真的触发 reload、D3 enter/update 在编辑期间的时序。这些只有 Playwright 驱动真实浏览器才能复现。**涉及定时器、异步渲染、DOM 时序的功能，必须有 E2E 回归守护**，不能只靠单元测试。

### 5. 用户的领域直觉比工具更快

用户一句「我们是否考虑了后台在 poll 数据」直接命中根因，比我自己加日志盲目排查快得多。当用户给出方向性判断时，优先沿那个方向验证，而不是从零开始 grep。

---

## Bug 4：Insert + 改名 + Enter 后，旧默认名「新节点」与新名并存约 2 秒

> **状态：✅ 已修复**（2026-07-15）
> 关联测试：[insert-node-flows.spec.ts](../../packages/frontend/e2e/insert-node-flows.spec.ts) 用例 10

### 问题现象

用户反馈：Insert 插入节点 → 改名（如 `aaa`）→ 回车后，画面**先显示「新节点」，再显示 `aaa`**，「新节点」会停留约 2 秒才消失。不是节点丢失，是改名瞬间有「新旧名并存」的视觉闪烁。

### 根因

Bug 1 修复时给 `loadData` 加了「编辑中跳过 reload」守卫（`if (inlineEditRef.current) return`）。但 `beginEditNode` 的 **onSave 回调自己也会调 `loadData`**，而 onSave 执行到 `await loadData()` 时 `inlineEditRef.current` **还没被清空**（它要到 onSave 末尾才 `inlineEditRef.current = null`）——于是 onSave 自己的 loadData 被守卫 skip，前端停留在 relink 前的 treeData（旧 temp 节点「新节点」仍在树里），直到 poller ~3 秒后触发 loadData（此时 onSave 已返回、ref 已清）才刷新成只有 `aaa`。

```
onSave(value="aaa"):
  await apiRenameNode(...)        ← 后端 relink 成功，old new-node 已删
  editingNodeIdRef.current = null
  await loadData()                ← inlineEditRef.current 还非 null → 守卫命中 → return，没刷新！
  updateFnRef.current?.()         ← 用旧闭包(旧 treeData 含 new-node)跑 update → new-node label 重建显示
  ...
  inlineEditRef.current = null    ← 太晚了，loadData 已经被 skip
```

诊断用 rAF 逐帧采样可见 label 列表：Enter 后 ~180ms 起同时出现 `新节点` 和 `aaa`，持续到 ~2000ms（poller 刷新）`新节点` 才消失。

修复后还剩 ~220ms 残留：relink 后旧 `<g>` 走 D3 exit 分支淡出，淡出期间「新节点」label 仍可见 220ms。这是第二个独立问题。

### 修复

在 [KnowledgeMap.tsx](../../packages/frontend/src/components/KnowledgeMap/KnowledgeMap.tsx) 的 onSave 里两处改动：

1. **在 `loadData()` 之前清 `inlineEditRef.current`**（不只清 `editingNodeIdRef`），让守卫放行 onSave 自己的 reload。

2. **relink 时（`res.nodeId !== nodeId`）在 loadData 前立即移除旧 temp 节点的 `<g>`**，并**删掉 onSave 末尾冗余的 `updateFnRef.current?.()`**。relink 是「同一逻辑节点换 id」，不是真删除，旧 `<g>` 不该走 exit 淡出（淡出会让「新节点」可见 220ms）。移除旧 `<g>` 后，loadData 的 `setTreeData` → useEffect 重建的 update 用**新 treeData**（旧 id 已不在），不会 re-enter，新节点正常 enter——换名是原子的。那行 `updateFnRef.current?.()` 是 loadData 被 skip 时的补救，现在 loadData 不 skip 了，它反而用旧闭包把已移除的旧节点 re-enter，必须删。

cancel（Esc）分支同样在 `apiBatchDeleteNodes` 之前清 `inlineEditRef`，避免撤销后 stale temp 节点残留到 poller。

### 验证

[insert-node-flows.spec.ts](../../packages/frontend/e2e/insert-node-flows.spec.ts) 用例 10：Enter 前装 rAF 逐帧采样器，断言 Enter 后任何一帧的可见 label 都不含「新节点」。修复前失败（130 帧 / ~2s 含「新节点」），修复后通过。9 个其他 insert 流程用例 + 3 个既有 insert e2e + frontend 574 单测 + smoke 全绿，无回归。

### 教训

**守卫的「自己人」也会被守卫挡住。** Bug 1 的守卫用 `inlineEditRef.current` 判断「编辑中」，本意是挡 poller 等外部 reload；但 onSave 是编辑流程的一部分，执行时 ref 还没清，被自己人的守卫挡了。加守卫时要问：**守卫的所有调用方，在守卫语义下是否都属于「该挡」的对象？** onSave 的 loadData 是「编辑结束后的刷新」，不该被「编辑中」守卫挡——要么 onSave 在调 loadData 前先退出编辑态（本修复），要么守卫区分「外部触发」vs「编辑流程内部触发」。

**「删 + 重建」的 DOM 操作要确认没有旧闭包把它复活。** 移除旧 `<g>` 后还调了 `updateFnRef.current?.()`，那是绑定旧 treeData 的闭包，把刚移除的旧节点 re-enter 了。ref 持有的闭包是 stale 的，显式调用它要意识到它读的是旧数据。
