# 最终方案：扁平文件 + 节点内容/结构分域版本（OCC + 短悲观锁）

> 日期：2026-12-21
> 状态：最终方案设计（未改代码）
> 前置：`plan/data-concurrency-analysis-2026-12-21.md`（现状）；`plan/option2-flat-files-structure-metadata-2026-12-21.md`（方案二 + 改良一）；`plan/two-hash-optimistic-concurrency-design-2026-12-21.md`（备选一，作废）。
> 选择：采用「方案二的扁平文件存储 + 改良一的文件内分域版本」，但**不把全图结构元数据大锁 `S` 作为正确性门槛**（改为可选内存索引/诊断）；正确性由**文件短锁 + 内容域/结构域哈希 + patch-only 提交 + 多文件 journal + 启动自检/修复**保证。
> 审计：2026-12-21 对照工程代码复核（`map-service.ts`、`map-structure/structure.ts`、`shared/schemas/map.ts`、锁与笔记/工具入口，三路独立审计交叉验证），发现 P0 级 8 处（静态锁集三操作成环、`_version` 刷新击穿域隔离、restore 造孤儿、双锁域未合并、session 互斥无替代、keyed 锁单例红线等）、P1 级二十余处未定义与现状不符；补充定义（D1–D12）与修订见 **§12**。§12-D 为实现前必须先拍板的内容，§1–§11 与 §12 冲突时以 §12 为准。

---

## 0. 一句话总览

- **存储仍是扁平文件**：`map.json`、`nodes/<id>/node.json`、`mastery.json`、HTML、笔记、`_trash.json` 等。
- **没有"全局地图锁"、也没有"整 turn 锁"**。每个写操作只拿它读写的文件的**极短物理互斥锁**（毫秒级）。
- **版本分域（逻辑乐观锁）**：
  - `node.json`（+ `mastery.json`）有 **内容域 `contentHash`** 与 **结构域 `structHash`**；
  - `map.json` 有 **根结构域 `rootStructHash`** 与 **根元信息域 `rootMetaHash`**；
  - HTML/笔记/其它单域文件用**整文件/组合哈希**。
- **提交协议**：短锁内重读最新文件 → 计算当前域哈希并与读时令牌比对 → 只在最新对象上 **patch 自己负责的域字段**（另一域原样保留）→ tmp+rename 原子写 → 释放锁。**绝不做锁外 check-then-write，绝不拿旧对象整对象回写。**
- 结果：改内容不校验结构，改结构不校验内容，**同一节点/父节点的内容编辑与移动/加删子节点可以并发、都成功**；只有真正改同一域（如两个结构操作改同一父 children、两个内容写基于同一旧内容）才冲突/重试；删除节点与编辑该节点属于真实生命周期冲突，用**节点身份锁**处理，不产生幽灵写入/孤儿节点。

---

## 1. 数据模型与文件

### 1.1 现有磁盘文件（不变）

| 文件 | 当前内容 | 本次是否改 schema |
|---|---|---|
| `<map>/map.json` | `{_version, _migration_failed, id, label, children:[{id,label,ref}]}`：根级 children 顺序 + 根 label + 根级 child label 镜像 | 否（只按域算 hash） |
| `<map>/nodes/<id>/node.json` | `id,label,parent?,children[],level,grade,tags,status,relations,node_type,html_files,primary_html_file,link_target,guidance?,note_uid?,_version` 等 | 否（字段不增不减，只按域算 hash） |
| `<map>/nodes/<id>/mastery.json` | mastery 数据（`mastery,last_topic,first_learn,last_review,quiz_count,last_quiz_at,concepts,_version`） | 否 |
| `<map>/nodes/<id>/*.html` | HTML 页面/viz | 否 |
| `<map>/.kw-notes/**` | 笔记正文/资产/事务/操作/建议等 | 否 |
| `<map>/nodes/_trash.json`、`_inbox.json`、`_orphan.json` | 集合元数据 | 否 |
| `quiz-evaluation.json` / `wrongbook.json` | 节点扩展数据 | 否 |

### 1.2 结构规范约定（本次要补的"不变量"）

1. **根级节点**：节点 id 在 `map.json.children` 中恰好出现一次。`node.parent` 的**磁盘表示为「字段缺失」**（旧数据可能写字面量 `"root"`）；**禁止写 `parent: null`**——schema 中 `parent` 是 `z.string().optional()`（`shared/schemas/map.ts:207`），`null` 会被 `readNode` 的 schema 解析拒绝。`null` 只允许出现在 §2.3 的哈希投影里（`normalizeParent` 把缺失/`"root"`/`null` 一律投影为 `null`）。`"root"` 字符串只是 API 参数层哨兵（`parentId === "root"`），不是磁盘值。（审计修正 F2，见 §12.2）
2. **非根节点**：`node.parent = P`（非空字符串），且 `P.children` 包含该 id 恰好一次；不在 `map.json.children` 中。
3. **软链接**（`link_target` 非空）：`children` 恒空（叶子），`link_target` 必须指向一个存在且非 link 的活节点。
4. 所有写路径**必须同时维护双端**：`C.parent` 与 `P.children` / `map.json.children`。现有 `addNodeInternal` 不保证写 `parent`（F8，`map-service.ts:1124-1127`）的路径要补齐；存量脏数据由启动 normalizer（§6）修复/标记。
5. 写盘前在锁内 re-read 最新值，**只 patch 自己域字段**；禁止把锁外旧的整对象写回。

---

## 2. 精确的哈希定义

### 2.1 规范化（canonicalization）

- 域哈希只对**解析后的语义 JSON** 计算、不是对原始字节；统一用：
  ```
  canonicalJson(value):
    - 对象：key 按字典序升序排序，递归处理值；忽略值为 undefined 的键
    - 数组：保持原顺序（children / relations / tags / html_files 顺序均按存储值）
    - 原始值：JSON 标准转义，UTF-8，无多余空白、无换行（JSON.stringify 风格）
  ```
- 哈希算法：SHA-256，输出小写 hex。
- 令牌格式带域前缀，禁止跨域误比：
  - `v1c:<hex>` = 内容域
  - `v1s:<hex>` = 结构域
  - `v1rs:<hex>` = 根结构域
  - `v1rm:<hex>` = 根元信息域
  - `v1f:<sha256>` = 单域文件（HTML/mastery 单独用时如需要）
  - 哨兵 `absent` = 文件/资源不存在
- 文件缺失/JSON 解析失败：节点操作视为冲突/损坏错误（不能当"没变"放行）；创建用 `expected = absent`。

### 2.2 `contentHash(X)` 精确公式

**内容域 = 节点自己的语义字段 + mastery.json**；排除结构域字段（`parent`、`children`、`link_target`）。HTML 文件字节不进入（有独立 `pageHash`），但 `html_files`/`primary_html_file` 绑定属于内容域（改绑定会变 contentHash）。

```
nodeContent = omit(parse(node.json), ["parent", "children", "link_target"])
mastery     = parse(mastery.json) 若文件不存在则 {}
contentProjection = { node: nodeContent, mastery }
contentHash(X) = "v1c:" + sha256(canonicalJson(contentProjection))
```

- `nodeContent` 明确包含：`id, label, level, grade, tags, status, relations, node_type, html_files, primary_html_file, guidance, note_uid, _version` 及任何未来/未知非结构字段。
  - `relations` 留在内容域（不是树结构）；改关联只校验两端 contentHash。
  - `note_uid` 留在内容域（不可变身份；clone 生成新 uid）。
  - `html_files`/`primary_html_file` 留在内容域（结构操作不碰）。
  - `_version` **不进哈希**（审计修正 F25：现写盘器每次写强制刷新 `_version`，进哈希会让结构写顺路使内容观察假冲突、击穿 C01；patch 写盘器原样保留读到的 `_version`）。
- `mastery.json` 字段全部进入 `contentHash`（改状态/掌握度/guidance 等需要同时更新 mastery 与 node.json 时，视为同一内容域事务；两文件都在同一短锁事务中按 journal 写）。`mastery.json` 缺失按 `{}`；存在但不可读 → 错误。
- **不含**：`parent`、`children`、`link_target`、HTML 页面文件字节、任何结构事实。

### 2.3 `structHash(X)` 精确公式

**结构域 = 节点的树位置/子节点/软链接指针**：

```
structProjection(X) = {
  parent: normalizeParent(node.parent),   // undefined/null/"root" → null；否则父 id 字符串
  children: [...node.children],           // 原顺序；每个元素是子节点 id 字符串
  link_target: node.link_target ?? null   // 软链接目标；同时决定"不能挂子节点"的叶子资格
}
structHash(X) = "v1s:" + sha256(canonicalJson(structProjection(X)))
```

- **为什么 `link_target` 在结构域**：它决定节点是不是软链接叶子（能否挂子节点）、以及删除/改名目标时的引用关系；把它放结构域后，结构前置条件（父不是 link）只靠 `structHash(父)` 就能校验，不会被内容写悄悄改变。
- **不含**：`id,label,status,tags,mastery,guidance,relations,html_files,primary_html_file,node_type,note_uid,_version` 等内容字段。
- 可选优化（不影响精确性）：节点存在性另用文件存在性/`absent` 表示；不把存在性混入 structHash 的值。

### 2.4 `map.json` 的根域哈希

`map.json` 同时有根级结构与根元信息：

```
rootStructProjection = mapJson.children.map(c => ({
  id: c.id,
  ref: c.ref ?? `nodes/${c.id}/node.json`
}))                                       // 根级 children 的 id/顺序/ref（结构）
rootStructHash = "v1rs:" + sha256(canonicalJson(rootStructProjection))

rootMetaProjection = {
  ...omit(mapJson, ["children"]),         // id,label,_version,_migration_failed 等
  childLabels: mapJson.children.map(c => [c.id, c.label]) // 根级 label 镜像
}
rootMetaHash = "v1rm:" + sha256(canonicalJson(rootMetaProjection))
```

> **审计修正（F27）**：`rootMetaHash` 在 §5 全表无消费者、且随加子/重排连带变化，是死令牌——**建议删除**，根 label 镜像 patch 靠 `map.json` 文件短锁 + 锁内复核"条目仍在"（条目已被 move 先行删除则跳过镜像、禁止复活条目）。保留仅作诊断指纹时须明示"不参与任何校验"。

- 根级 child 的 `label` 是节点内容的镜像副本（节点自己的 label 在 `node.json` 内容域）：修改一级节点 label 需要同时 patch `node.json.label`（校验节点 `contentHash`）和 `map.json` 对应 child 的 `label` 镜像（在 `map.json` 短锁内只改该字段，保留其它 children/顺序/root meta）。
- `rootStructHash` 只管根 children 的 id/ref/顺序，不包含 label（这样只改根级 label 不会误判根结构变化）。

### 2.5 其他资源令牌

| 资源 | 令牌 | 说明 |
|---|---|---|
| HTML 页面/viz 文件 | `pageHash = v1f:sha256(raw bytes)`（**已拍板定死：整文件字节 sha256**，废弃现有 body-only SHA1 口径——head/title 变化同样触发冲突，为接受的代价；编辑读整个文件、写整个文件，校验与写同一短锁内，见 §12-F21） | 节点内容哈希不含 HTML 字节 |
| 笔记 | 现有 `computeNoteRevision`（`sha256:` 包含 markdown+assets 事实+noteUid/generation+target） | 复合资源令牌；也可拆成对应文件哈希集合；等价 CAS，校验时短锁内重算 |
| `quiz-evaluation.json`、`wrongbook.json` | `v1f:sha256(raw bytes)`（单域文件） | 各自独立锁 |
| `_trash.json`、`_inbox.json`、`_orphan.json` | `v1f:sha256(raw bytes)`（解析 byte hash；patch 时在锁内重读合并） | 删除/恢复/清理与结构事务共同加锁 |
| `mastery.json` 单独 | 不单独发令牌；属于 `contentHash` | 只读 mastery 的工具可只读文件 |
| 其他 JSON（profile/learning-plan/view-state 等） | 各域自定/整文件 hash | 不在本文树不变量范围内 |

### 2.6 各字段归属总表

| 字段 | 域 | 说明 |
|---|---|---|
| `id,label,level,grade,tags,status,relations,node_type,html_files,primary_html_file,guidance,note_uid,_version` | **内容域** | 改这些只看 `contentHash` |
| `mastery.json` 全部字段 | **内容域** | 同上 |
| `parent` | **结构域** | 归一化 null=根级 |
| `children`（顺序） | **结构域** | 直接子节点 |
| `link_target` | **结构域** | 软链接目标 + 叶子资格 |
| HTML 文件字节 | **页面文件 hash** | 独立文件 |
| `map.json.children[].id/ref/顺序` | **根结构域** | `rootStructHash` |
| `map.json` 其它 + `children[].label` 镜像 | **根元信息域** | `rootMetaHash`（label 镜像同时跟随所属节点内容） |

---

## 3. 数据不变量（树正确性的判定标准）

"并发不出问题"的正式判定：**每个事务完成后 + 崩溃恢复后**，以下不变量成立（`Live(n)` = `nodes/<id>/node.json` 存在且不在 trash；`Trash(n)` = `nodes/_trash/<id>/` 存在且 trash 集合有条目）：

- **I1 唯一归属**：每个 `Live(n)` 节点恰满足以下之一：
  - (a) `parent(n) = null` 且 `n` 在 `map.json.children` 中出现 1 次；或
  - (b) `parent(n) = P`（`Live(P)` 且 P 非 link），且 `P.children` 中 `n` 出现恰好 1 次，且 `n` 不在 `map.json.children` 中。
- **I2 引用完整（无悬空/无遗漏）**：
  - `map.json.children` 的每个 id 都存在且 `Live`；
  - 每个 `Live(P).children` 的每个 id 都存在且 `Live`；
  - `Live` 的每个节点都被 root 或某个 live 父节点恰好引用一次（不能是"硬盘上存在但没人指向"的孤儿）。
- **I3 无重复/无双亲**：任一 `children` 数组和 root children 内无重复 id；每个节点不会同时出现在两个父节点的 children 里。
- **I4 无环**：沿 `parent` 链必达 root，不形成环。
- **I5 软链接叶子**：`link_target != null` 的节点 `children = []`，且 `link_target` 指向现存非 link 活节点（或指向即将被删除时先清理链接）。
- **I6 活/回收站互斥**：同一 id 不能同时 `Live` 且 `Trash`；trash 内 entry 与目录对应。
- **I7 磁盘一致**：`nodes/` 下每个含 `node.json` 的节点目录要么对应一个 `Live` 且满足 I1–I4；构建/迁移产生的暂存目录不算（用 staging 前缀/目录隔离），事务未完成由 journal 收尾；不存在"父 children 指向不存在目录"或"存在目录却无入引用"（除显式暂存区）。
- **I8 内容/结构互不损坏**：结构写（加/删/移动/重排/rename-id 等）不得丢失或重置任何节点的内容字段（除明确的内容清理操作如删除时清理 relation/link，它们作为独立内容域 patch 处理并校验）；内容写不得改 `parent/children/link_target`（除专门结构操作）或丢失其他内容字段。

> 次级约束（不属于树不变量；2026-12-21 拍板状态如下）：
> - 同级 label 唯一：**已拍板扩展到改名路径**（笔记创建 + `renameNodeLabel`/`update_node` 改名均查重，锁父文件+锁内对最新兄弟集复核，见 §12-D5）；
> - `maxNodeCount`/`maxPageCount` 上限：**已拍板为软约束/advisory**（并发可越界、事后告警不拒绝，见 §12-F40），不在树安全核心内；
> - relations 引用完整性：**已拍板删除必清**（作为内容域清理事务随删除同事务，见 §12-D9），见删除/合并操作。

---

## 4. 锁模型与提交协议

### 4.1 两类"锁"必须区分清楚

1. **逻辑版本（乐观锁令牌）**：`contentHash` / `structHash` / `rootStructHash` / `rootMetaHash` / `pageHash` / 笔记 revision。用于判断"我读到的东西还是不是我看到的那个"。
2. **物理短锁（悲观互斥）**：按资源 key 的内存互斥锁（FIFO、可重入/事务上下文、超时兜底）。**校验与写入必须在同一把物理短锁内**；同一文件的内容域和结构域共享**同一把文件短锁**（因为最终写的是同一个 `node.json`，必须串行落盘 + 各自 patch），区别在**校验哪个域哈希、patch 哪些字段**。

锁 key 空间（同一 map 内；key 带 map scope，跨图不互斥）：

| key | 用途 |
|---|---|
| `file:<mapKey>:<relPath>` | 某个文件（node.json、map.json、mastery.json、html、trash.json、note 文件等）；不存在的新文件同样用其未来路径 key 串行化创建 |
| `identity:<mapKey>:<nodeId>` | 节点生命周期/身份锁：delete/restore/permanent-delete/rename-id/HTML 编辑/笔记写/目录移动等需要保证"节点目录仍是活的同一个节点"的操作 |
| `gate:<mapKey>` | map 级维护读写门（极少数全图操作：rename-id、git revert、大规模批量导入/删除）；正常事务拿共享读（几乎无开销），维护操作拿排他写（拒绝/等待并发的正常提交） |

**全局获取顺序**（防死锁）：
1. 把本次事务的**全部** key（`gate:` 共享/排他、`identity:`、`file:`、跨图时含对方图的 key 与 `catalog:`）放进一个集合，**按字符串字典序统一排序**后依次获取。gate 不单独先行——单独先行在跨图事务（A→B 与 B→A）与"gate 排他等待者 vs 文件锁"组合下会破坏全序（审计修正 F10，见 §12.2/§12.3-D8）。gate 读写锁必须**写者防饿死**（有排他等待者时其后共享请求排队），否则维护操作可被无限涌入的普通事务饿死。
2. 获取必须在**有界等待**内完成（按操作类给上限，超时返回冲突/忙而非无限挂起；现行 MapService 写路径 `withWriteLock` 无限等是 §12.3-D10 要收敛的现状）。
3. 全部校验通过并写盘完成后逆序释放；任何异常 finally 释放。**嵌套事务**规则见 §12.3-D8（内层加入外层事务、不单独取锁）。

### 4.2 提交协议（每个写操作的唯一路径）

```text
withDomainTransaction(mapScope, {
  validate: [ { key, domain, expected }, ... ],   // 逻辑令牌（可来自请求/读时观察/操作前置）
  lockKeys: [ fileKey/identityKey... ],            // = validate keys ∪ 实际写入/存在性检查的文件 keys ∪ identity
  apply(tx): 
    // 1. 锁已获取（gate 共享 + sorted locks）
    // 2. 对 validate 的每个资源：从磁盘最新读取（tx 内缓存）→ 计算对应域哈希 → 与 expected 比对；不符抛冲突
    // 3. 业务前置在最新状态上复核（父存在/非 link/无环/新 id 不存在/引用者名单...）
    // 4. 自己重新计算要写的内容：只从最新对象 patch 自己域的字段；
    //    绝不使用锁外读到的旧对象整对象回写
    // 5. 所有文件先算好 tmp/bytes；原子写（tmp + atomicRename）；多文件按 journal（§6）
    // 6. 返回新版本令牌（供刷新观察集/响应）
})
```

**必须遵守**：
- 校验键必须加锁（不能只锁写键）；校验失败在任何写盘之前发生。
- 同一事务要对多个节点/文件校验+写时，一次拿齐排序后的所有 key；锁内禁止 LLM/网络/大解析/git commit/子代理等待。
- 单文件内容 patch 只写 `node.json`（或 `node.json + mastery.json` 两文件同事务）；结构 patch 只写 `node.json` 的结构三字段（parent/children/link_target）和/或 `map.json` children；结构事务绝不重写内容字段，内容事务绝不重写结构字段。
- **内容域与结构域共享 node.json 短锁**：锁内核验各自域 → patch 各自字段 → 写盘；两个域可以先后都成功（先写者改变自己域 hash，后写者校验自己域仍等于其读时令牌，patch 自己字段时从最新对象出发保留先写者字段）。
- 写成功后刷新同 turn 观察集的对应令牌；后台任务不得继承父 turn 的锁/观察上下文（修复 ALS 泄漏）。
- 读取不加写锁（延续现状）；锁只影响写提交的串行化。

### 4.3 Turn 观察集与令牌传递

- `TurnObservationStore` 每个节点记录 `{contentHash, structHash}`；HTML 页面记 `pageHash`；笔记记 revision；`search_nodes` 返回的节点同样记录；`buildAgentContext` 的整图摘要只作 soft 不参与冲突。
- 写工具/服务：把"操作自身读到的前置状态"与"turn 观察集中与本次目标/依赖相关的令牌"一起放入 `validate`（只取对应域：内容操作取 content，结构操作取 struct）。
- 读工具后模型还基于旧信息做决策时，内容/结构域变更分别触发对应冲突：内容冲突让模型重读内容；结构冲突让模型重新查询树结构。
- 自动重试仅对"重读最新后重新施加语义仍成立"的操作（见 §7）；不自动重放整个 LLM turn。冲突返回 REST 409（含冲突键/域/当前令牌）或 ToolResult 错误 + `data.conflicts`。

---

## 5. 操作清单：校验哪个哈希、锁什么、patch 什么

> 记法：
> - `C(X)` = contentHash(X)；`S(X)` = structHash(X)；`RS` = rootStructHash；`RM` = rootMetaHash；
> - `P` = 父节点；`root` = map.json；`page(X,f)` = 页面文件 hash。
> - "结构写"操作只校验结构域（除非另有说明）；"内容写"只校验内容域。所有锁都在短事务内按 §4.1 排序获取。

### 5.1 内容域操作（不校验结构哈希）

| 操作 | validate（逻辑令牌） | 锁 key（含写入/前置） | patch / 说明 |
|---|---|---|---|
| 改节点内容字段：`update_node` 元数据（label/level/grade/tags/node_type）、`update_status`、`update_mastery`、`writeGuidance` | `C(X)`（turn 观察过必带；操作自身重读可只做前置） | `file:node.json(X)`、`file:mastery.json(X)`（若写 mastery） | 锁内从最新 node.json/mastery.json 出发，只改目标内容字段；**绝不改 parent/children/link_target** |
| 加/删 `relations`（`add_relation` 等） | `C(X)`、`C(Y)`（两端） | 两节点 `node.json`（+ 若清理多节点逐个加入） | 各自 patch `relations`；不碰结构字段；两节点按序加锁 |
| 一级节点改 label（根级镜像） | `C(X)` | `node.json(X)` + `map.json` | patch node.json.content.label + map.json 对应 child 的 label 镜像（在 map.json 锁内只改该字段，保留 children/rootMeta）；不校验 `rootStructHash` |
| 改 HTML 正文（`edit_html`/`insert_html`/子代理 edit） | `page(X,f)`（整文件字节 hash；若同时改绑定再加 `C(X)`） | `identity:X` + `file:page`（+ 若绑定变更 `node.json(X)`） | 锁内读最新页面 bytes、比对 `page` 哈希，套用替换/插入，tmp+rename 写；不改 node.json（绑定变更另算内容 patch） |
| 新增/归档/认领 HTML 页面（`addHtmlFile(s)`/`archiveHtmlFiles`/`adoptHtmlFiles`/页面导入） | `C(X)`（html_files/primary 绑定规则）；覆盖已有页面再加 `page(X,f)`；新页面文件 `absent` | `node.json(X)` + 受影响 page 文件（+ identity X） | patch node.json 内容域的 html_files/primary_html_file；页面文件 tmp+rename；archive 移动文件属页面域（同事务 journal） |
| 笔记保存/恢复/保存版本/applyProposal（已有 `baseRevision`） | 笔记 revision（= 笔记文件+资产的组合哈希）；若改节点绑定再加对应 node 内容 | note 文件 key + identity:X（防删节点目录并发） | patch 笔记文件/资产；不碰结构；proposal 建新节点时走结构事务（§5.2） |
| quiz-evaluation / wrongbook 写入 | 单域文件 hash（`v1f`）或不存在 `absent` | 对应文件 key + **identity:X 强制**（审计修正 F26：现 `writeQuizEvaluation` 含 `ensureDir`，无 identity 与 delete 并发会重建幽灵目录） | 整文件原子写；不校验结构；禁止 `ensureDir` 复活已删节点目录 |
| 改 guidance / note 内 markdown 冻结等 | 用对应 node `C(X)`（若写 node.json）或单独文件 hash | 对应文件 key | 同上 |

### 5.2 结构域操作（不校验内容哈希）

| 操作 | validate（结构令牌） | 锁 key（含前置/写入） | patch / 结构不变量保证 |
|---|---|---|---|
| **新建节点 C 到 P 下**（`create_node`、REST add、`addNoteNode`、`addLinkNode`、`add_intermediate_node` 的新节点部分等） | `S(P)`（P=root 时 `RS`）；新节点目录/id `absent`；若 P 非 root 且需校验存在性已由 S(P)；soft-link 不能挂子：由 `S(P).link_target` 覆盖 | `file(node P 或 map.json)` + 新节点 `file(node C)` + identity:C（创建）；若 root 则 map.json | P.children / root.children 追加 C（保留 P 内容/其他 children）；创建 C 的 node.json（初始 struct+content）。锁内复查 P 存在/非 link/C id 不在 children 且目录不存在；冲突按 §7 重试 |
| **新建笔记节点**（`createNote`） | `S(P/root)`；新节点/note 文件 `absent`；同级重名需读兄弟节点 `C(兄弟)`（把被读兄弟加入 validate/lock，或锁内最新重查+校验） | 父/root 文件 + 新节点/note 文件 + 被查兄弟 node.json（重名唯一性）+ identity:new | 结构同新建；额外写笔记正文/操作记录；收敛重名检查与并发改名 |
| **添加软链接**（`create_link_node`/`addLinkNode`） | `S(P/root)`；新 link id `absent`；目标节点 `S(target)`（存在且非 link/非 link_target 变化） | 父/root 文件 + 新 link 节点 + `file(node target)`（锁目标存在性） | 在父 children 追加 link id；写 link node（`link_target` 属结构域）；不修改 target 文件内容 |
| **重排子节点**（`reorderChildren`） | `S(P)`（当前 children 顺序/成员） | `node.json(P)`（root 不支持） | 锁内校验 desiredOrder 是当前 children 的合法置换；只替换 `children` 数组；不碰内容 |
| **移动节点 X：P_old → P_new** | `S(X)`、`S(P_old)`、`S(P_new)`、**P_new 祖先链每个节点的 `S`**（环检测/祖先稳定）、如涉及根级再加 `RS` | `node.json(X)`、旧父、新父、**新父的祖先链**（到根）、`map.json`（若 old/new 为 root）；按 key 排序 | 锁内重读最新：确认 X.parent/旧父 children/新父非 link；从当前真实父移除（不能信旧参数）；`X.parent` 改为新父/root 归一；旧父/新父 children 增删；若根级同步 map.json children（含 label 镜像取自当前 X 或已有值）；**不校验 C(X)/C(父)**，保留它们最新内容字段 |
| **删除叶子节点 X 入回收站**（`deleteNode`/`moveToTrash`） | `S(X)`（必须无 children；link 可删）、`S(P/root)`（X 仍在预期 children/位置）；`_trash.json` hash；链接引用者集合（见下）；被清理 relations 的其它节点 `C` | `identity:X`、`node.json(X)`、父/root 文件、`_trash.json`、受影响 link 节点/目标文件、relation 清理节点文件 | 锁内复核 X 仍存在、structure 前置成立；从父/root children 移除 X；`node.json(X)` 移入 `_trash/X` 并写 trash entry；引用者按 force 名单复核（新引用者会改变目标/links 状态 → 冲突）；清理其它节点 relations 属内容 patch（按 C 校验/锁，**已拍板必清**，§12-D9）。**不校验被删节点自身 `C(X)`——已拍板定案**（编辑先完成则随 X 进 trash，删除先则编辑冲突；与被清理持有者须校验 `C` 不冲突，见 D9） |
| **删除子树/批量删除**（`batchPermanentDelete` 等） | 删除集全部节点 `S`（+ 其父/root `S`）；如保留前置引用语义需 links 校验 | **强制维护门 `gate` 排他**（审计修正 F29：原"或锁删除集"二选一被三操作交错击穿，删除）；`_trash.json` | gate 内按最新拓扑重建集与**确认集比对，不一致整单冲突**（不静默扩大连删）；现状 `batchPermanentDelete` 为永久删非移 trash、吞错报全功，journal 化后如实回报 |
| **恢复节点**（`restoreNode`/`restoreFromTrash`） | 目标父 `S`（存在/非 link/children 当前状态）；root `RS` 如根级；`_trash.json` hash；X 在 trash 且不在 live（identity absent/exists 校验） | `identity:X`、父/root 文件、`_trash.json`、X trash 文件 key；**连带 link**（见下）另加各自 identity/文件 key（锁集由 §12.3-D1 发现协议在锁内复核） | 复核后把 X 从 trash 移回 nodes、`X.parent` 设为当前父（根级为字段缺失，见 §1.2-1）、父/root children 追加、trash 删条目。**连带语义（现状 `restoreNode:2230-2262`，原表漏写）**：真节点恢复后扫 trash 中 `link_target=X` 的 link 一并捞回（link 的父已不在则跳过该 link 并列入 `skipped`）。**原父不存在时禁止先移目录**（现状 `restoreFromTrash:2015-2017` 是"先移目录、后发现父缺失只打日志、仍删 trash 条目"→ 制造无引用孤儿目录，与 I2 冲突；新语义改为拒绝恢复并返回冲突）。（审计修正 F7） |
| **彻底删除/清理回收站**（`permanentDelete`/`permanentDeleteNode`） | trash 集合 hash；目标在 trash（X 不在 live） | `identity:X` + `_trash.json` + trash 目录 key | 不涉及 live 树；删除/清理 trash 关联 link；若清理 live 引用则按内容清理事务 |
| **复制/克隆子树 X → T**（`cloneSubtree`） | 源子树全部节点的 `S` + `C`（读取内容快照）；`S(T/root)`；新 ID 均 `absent` | 源子树所有 node 文件（读校验/短锁）+ 目标父/root 文件 + 新节点路径/identity + 新页面文件 key | 先在锁外读源内容/规划；提交锁内复核源 `S/C` 全部未变、T 非 link/存在、新 id 不存在 → 写新节点文件（含新 note_uid）+ patch T.children/root；源文件不改；新 ID 冲突重分配/冲突 |
| **合并/合页/插中间节点**（`merge_nodes`/`combine_pages`/`add_intermediate_node`） | 涉及源/父/子节点的 `S`（重挂/删源/换父）；被复制/读取内容的源节点 `C`（内容变更则冲突）；新节点 absent | 涉及节点 node 文件 + 新节点/identity + 父/root 文件 + 受影响的 link/relations 节点；按序 | 多键短事务（或大操作维护门）；锁内最新拓扑复核后统一 patch 结构字段、写新内容文件、移源入 trash；清理内容引用按 C 校验 |
| **rename-id**（`renameNodeId`） | 全图（所有涉及节点/S/C/链接/HTML URL） | `gate` 排他维护门；旧/新 identity；所有受影响节点文件；journal | 锁死期间不并发；按 journal 重写目录/引用；完成后更新/重建缓存；不建议并发优化 |
| **应用笔记 proposal 创建节点** | 同新建结构事务（`S(父/root)` + 新节点 absent） | 父/root + 新节点/note + identity | 结构 patch + 写 note 内容文件 |
| **访问/删除软链接目标时**（`link_target` 变化/清理） | 变 link_target：link 节点 `S` + 旧/新目标 `S`（目标存在/非 link）；删除目标：目标 `S` 未变 + 引用者名单复核 | link 节点文件 + 目标节点文件（验证存在性） + 父/root/相关 cleanup 文件 | 写 link_target 属结构域；目标删除/改名时持目标锁重算/复核引用者，避免新 link 在检查后插入；link 删除/连带入 trash 按结构事务 |

### 5.3 批量/元操作/外部系统

| 操作 | 校验 / 锁 / 说明 |
|---|---|
| 分享/计划包导入、fork（`share-service`）、页面批量导入 | ZIP/计划解析、规划在锁外；写盘阶段对目标父/已存在节点做 `S`/`C` 校验、新 ID absent、新文件写 + journal；大导入取 `gate` 排他（只在写盘阶段）；不阻塞 LLM |
| 地图操作预览确认发布、跨图 transfer（`preview-service`/`publish-service`/`transfer-service`） | 已有 per-change 前置 sha256 直接对应文件 CAS；结构变更加目标 `S`/`RS`；发布阶段锁涉及文件 + journal；跨图锁按 `(mapKey, key)` 全序获取 |
| MCP page 写 | `expected_sha256` → page 文件 hash（整文件，见 §12-F21 拍板）；`expected_revision` → **保留全局计数**（数值语义不变，比较在域事务锁内做，见 §12-D7）；`node.json` 绑定变更同时校 `C(X)`；锁 page + node |
| MCP batch 写 | 逐项文件/节点校验 + 目标父/S；整批用多键短锁/维护门仅在写盘阶段；全部校验通过再写或用 journal 回滚 |
| 后台批次/handoff/wake 子代理 | 每个工具/服务写都走同一内容域/结构域事务与排序锁；不继承父 turn 的锁上下文与观察集；冲突返回工具结果让子代理/模型重试 |
| Git 回退 | `gate` 排他维护门内执行 restore/清理；完成后重建/失效内存结构索引（若启用）；客户端令牌自然失效（内容/结构哈希从新盘重新算）；Git 作为最终兜底 |
| 启动自检/normalizer | 读取 root + 全节点，按 §3 I1–I7 检查；修复可确定项（缺失 parent 标注/补写、清理 staging/orphan dir、按 journal 完成未完成事务）；不可修项记录/拒绝启动或只读；不依赖内存版本 |

---

## 6. 并发枚举与正确性推演

### 6.1 证明骨架（为什么不会出现孤儿/遗漏/重复）

- **公理 A（同文件写串行）**：任何对同一文件的提交都在同一 `file:` 短锁内完成"重读→校验→patch→原子写"，同刻只有一个写者。
- **公理 B（域不重叠）**：内容操作只 patch 内容字段（校验 `C`）；结构操作只 patch 结构字段（校验 `S`/`RS`）；两者即使相邻/串行也不会覆盖对方字段（各自从锁内最新对象出发）。结构操作绝不写内容字段（除显式清理事务，会把自己的内容 patch 纳入校验/锁）；内容操作绝不写 parent/children/link_target。
- **公理 C（父列表写者都必须持父锁并校验/复核）**：任何修改 `X.children` 或 `map.json.children` 的操作必须锁住该父文件（或 `map.json`）并在锁内基于最新 children 做增/删/置换与前置校验（`S(P)` / `RS` 或等价重读复核）。因此同一 children 数组的写操作完全串行，不会并发 RMW 丢 id/重复 id。
- **公理 D（子节点存在性）**：新增/移入前在锁内验证新节点/id 不存在（文件系统 + 父 children 检查）且父存在；删除/移出前在锁内验证目标实际在当前父下；操作失败在写盘前返回。
- **公理 E（生命周期串行）**：delete/restore/permanent-delete/rename-id/HTML/notes 等涉及节点目录存在性的操作共享 `identity:<id>` 锁；因此不会出现"删除移走目录的同时有写者在旧路径创建幽灵文件/写到错误目录"。
- **公理 F（环检测稳定）**：move 锁并校验 X、旧父、新父及新父祖先链的 `S`；所有可能改变这条链父指针的结构操作都要锁链上节点（见操作表），故校验时看到的父链在锁持有期稳定，环检测结论有效。
- **公理 G（原子写与恢复）**：单文件 tmp+rename；多文件操作有 journal，崩溃后恢复重放/回滚到满足不变量的边界；启动 normalizer 作为第二道防线。

由 A–F：树结构字段的每次变更都是"某一父节点 children 列表的串行修改"+"对应节点 parent/link_target 的同事务配合"；无并发交错能同时改同一父的 children，也不会在旧父已移除后仍向旧父写入（move 在锁内读当前真实 parent）。因此 I1–I8 在事务边界成立。下面逐对枚举验证。

### 6.2 枚举场景：内容 × 结构（核心诉求：尽量不卡）

| # | 并发操作 | 锁交叠与顺序 | 结果 | 说明/不变量 |
|---|---|---|---|---|
| C01 | LLM 改 X 的 label（内容） vs 用户移动 X（结构） | 两者都锁 `node.json(X)`；先到后到串行 | **都成功** | 内容写校验 `C(X)`（移动不改内容→仍等）；移动校验 `S(X/父)`（改 label 不改结构→仍等）；各自 patch 本域，保留对方字段；I8、I1–I4 |
| C02 | 改 P 内容 vs 往 P 添加子节点 C | 两者都锁 `node.json(P)` | **都成功** | 内容改 P.label/status；结构只 patch P.children；C 的 `parent=P` 写入；内容哈希不含 children，结构哈希不含 label |
| C03 | 改 P 内容 vs 删除 P 的某个子节点（或重排 P.children） | 锁 `node.json(P)` | **都成功** | 删除/重排只 patch P.children；内容 patch 保留 children 最新；I2/I3 |
| C04 | 改 X 内容/加 HTML 绑定 vs 重排/移动 X 的父（不影响 X 自身文件） | 不同节点文件（或 X 自身移动时同锁） | **都成功**；若移动 X 自身：同 C01 | 结构变化不改内容；内容变化不改结构 |
| C05 | 编辑 X 的 HTML 正文 vs 移动 X | HTML edit 锁 `identity:X`+page 文件；move 锁 X/父 node.json+map | **都成功**（无交集） | 移动不改节点 id/目录，HTML 路径不变；无需 identity 重叠 |
| C06 | 编辑 X 的 HTML 正文 vs 删除 X | 两者共享 `identity:X`（delete：identity+X node+父/root+trash；edit：identity+page） | 串行：**编辑先→删除带走含新内容的 X 入 trash；删除先→编辑锁内发现节点已不在/identity 不存在，返回冲突 404，不写文件** | 无幽灵 HTML/不写进 trash 目录；I6/I7；用户可接受"删除前完成的编辑保留在回收站" |
| C07 | 改 X 内容 vs 删除 X | 两者共享 `node.json(X)` 锁（delete 也锁 X 文件/identity） | 串行：编辑先→删除把更新后内容移入 trash；删除先→编辑校验时文件已 absent/节点不存在→冲突不写 | 不出现"删除后旧路径被内容写重建"；内容改动不阻塞到删除完成前（仅锁串行） |
| C08 | 改 X 内容 vs 复制/克隆 X 子树 | clone 提交锁源子树节点并校验所有源 `C`；内容写锁 X | 若内容写在 clone 校验前提交：clone `C(X)` 校验失败→重试/冲突重新快照；若 clone 先提交：clone 得到旧一致快照，编辑随后成功 | 复制不产生混合快照；编辑不被无故阻挡（只冲突于同一源子树被复制瞬间） |
| C09 | 改 P 内容 vs 把 X 移动进 P（作为新子） | 都锁 `node.json(P)` | **都成功**（移动校验 `S(P)`，改内容不改 S；改内容不因 children 变化冲突） | 与 C02 同理；无孤儿 X（X.parent 指向 P 且 P.children 含 X） |
| C10 | 改 X 内容 vs X 的 `link_target` 变化（合并重链/改名等） | 都涉及 `structHash(X)`？`link_target` 属结构域，内容写不校验 S 且 patch 不碰 link_target；结构写校验 S(X) 只 patch link_target | 都成功（若同一文件锁串行，各自 patch 不同域字段）；结构写不会覆盖 label | 语义上 link_target 改变不影响 X 内容字段；link 叶子约束由结构写维护 |
| C11 | 两个内容写同一节点同字段（都基于旧内容） | 共享 `node.json(X)` 锁；双方 validate `C(X)` | 第一个成功改 C→C2；第二个 `C` 不匹配→冲突/重读后重试（或返回模型/409） | 不会静默丢更新；不同字段是否自动合并见 §7 |
| C12 | 改 X 内容 vs 加/删 relation X-Y | 都锁 X/Y node.json；关系写校验 `C(X),C(Y)` | 串行；若内容写先改 C，relation 校验冲突→重读；反之关系改 C 后内容写冲突→重读 | relation 在内容域；无树结构影响 |

### 6.3 枚举场景：结构 × 结构（父列表/拓扑）

| # | 并发操作 | 锁交叠与顺序 | 结果 | 说明/不变量 |
|---|---|---|---|---|
| S01 | 同父 P 并发加两个子 C1、C2 | 双方都锁 P（及各自新 C）→ 串行 | 第一个成功 `S(P)` 变；第二个校验 `S(P)` 失败→**自动重试**：重读 P 最新 children、复查 id/重名，追加→成功（或返回冲突）；最终 P.children 含 C1、C2 各一次 | 无丢子/无重复；I1–I3 |
| S02 | 同父 P 一加子 C、另一删子 D | 双方锁 P → 串行；各自校验 S(P) | 第一个成功改变 S(P)，第二个冲突重试：重读最新后删除/追加仍有效→都成功；若操作针对同一 id 冲突 | 不丢 C、不残留 D 引用 |
| S03 | 同父 P 重排 vs 加/删子 | 双方锁 P | 串行；后者 S(P) 变化→冲突/重试；reorder 只对当前 children 置换有效，成员变了需重读决定 | 不会把并发新增子节点覆盖掉（reorder 校验 S(P)/最新置换） |
| S04 | 同父 P 同时移动两个不同子节点出去（均改 P.children） | 双方锁 P（+各自 X/新父）→ 串行 | 第一个改 P.children、X.parent；第二个校验 S(P) 失败→重试/冲突；重试时基于最新 P.children 删自己的 X（不能基于旧数组覆盖）→ 两者都正确（或冲突返回） | 不能用旧 children 整数组覆盖（patch-only 从最新删 id）→无丢子 |
| S05 | 移动 X 到 P2 vs 移动 Y 到 P1（X 原在 P1、Y 原在 P2） | 双方都锁 P1/P2/X/Y（P1/P2 共享）→ 串行 | 第一个改 X.parent、P1/P2 children；第二个校验 `S(P1/P2)`/`S(Y)` 失败→冲突/重试（重读当前真实父）→ 最终两节点各归属正确一次 | 不会出现 X/Y 同时在两个父或都不在（旧父清理基于锁内最新 parent/children） |
| S06 | 移动 X（A→B） vs 删除 X | 都锁 X、A/B（delete 锁 X 与父）→ 串行 | move 先：X 到 B，delete 需基于最新父 B 删除（旧父 A 的 S 校验失败→重试/冲突）；delete 先：X 移 trash，move 锁内发现 X/旧父引用不一致/不存在→冲突；**不会留下被移走仍被引用的 X** | 见 §6.4 时间线；I1/I2/I6 |
| S07 | 移动 X（A→B） vs 删除 B（新父） | 共享 B 锁 | move 先：X 成 B 子；delete B 若只允许叶子→校验 S(B) 发现 children 非空→拒绝/冲突；若删子树则维护门重读最新含 X 一并移 trash；delete 先：B 不在/trash，move 校验 S(B) 失败→不写 | 不会把 X 挂到已删 B 下成为悬空节点 |
| S08 | 移动 X（A→B） vs 删除 A（旧父） | 共享 A 锁 | move 先：X 从 A 摘除；delete A 若此时叶子可删（或子树删除重读）；不会把 X 一起误删/留悬空；delete 先：A 不在，move 校验失败 | 无遗漏/无悬空 |
| S09 | 移动 X（A→B）vs 往 X 下加子 C | 共享 X 锁 | 串行；move 改 X.parent、加子改 X.children；双方校验 `S(X)`：后到者失败/重试；重试后 X 在新父下且有 C | 子树随 X 移动，C.parent=X；I1/I4 |
| S10 | 移动 X 到 Y 下 vs 移动 Y 到 X 下（成环竞争） | move1 锁 X,Y,Y祖先；move2 锁 Y,X,X祖先 → 交集 X/Y → 串行 | 第一个按当前拓扑合法性执行；第二个锁内重新做环检测（基于最新 parent 链）→ 若成环拒绝/冲突；不会出现环 | 公理 F；I4 |
| S11 | 移动 X 到 Y 下 vs 移动 Y 的祖先 Z 到 X 下（潜在成环） | move1 锁 Y 及祖先链（含 Z）、X；move2 锁 Z、X、X 祖先链 → 交集 Z/X | 串行；后到者校验祖先链 `S` 失败或最新环检测拒绝；无环 | 必须把**新父祖先链**加入锁与校验（§5.2 已规定），否则此场景会漏；本次细化关键发现 |
| S12 | 移动 X 到 Y 下 vs 移动 Y 本身（改 Y.parent，但不动 X） | 共享 Y 锁（move1 锁新父 Y+祖先；move2 锁 Y+旧/新父） | 串行；move1 校验 `S(Y)`/祖先链若变→冲突重试；最终 X.parent=Y 且 Y.parent=最新父；若新父链变化不影响成环仍按最新校验 | 避免 X 挂到移动中的 Y 旧位置关系错误 |
| S13 | 移动 X vs 往旧父 A 下加子（改 A.children） | 共享 A 锁 | 串行；后到者 S(A) 校验失败→重试基于最新 children；不丢新子/X 归属 | I3 |
| S14 | 删除叶子 X vs 往 X 下加子 C | 共享 X 锁；delete 校验 S(X) children=[]；加子校验 S(X) 后改 children | 加子先：X.children 非空→delete 校验 S(X) 失败/重试后拒绝（有子需批量）；delete 先：X 不在→加子校验 S(X) 失败，不新建 C | **不产生孤儿 C**（C 不会在没有活父的情况下落盘） |
| S15 | 删除父 P（叶子） vs 添加子节点到 P | 同 S14（共享 P） | 同 S14；删除先则加子失败不写新节点文件；加子先则删除因 P 非叶子拒绝/走批量 | 无悬空/无孤儿 |
| S16 | 删除叶子 X vs 重排父 P.children | 共享 P（delete 锁父/root） | 串行；先删则 P.children 变，reorder 校验 S(P) 失败；先 reorder 后 delete 校验 S(P) 同步；结果合法 | I2/I3 |
| S17 | 删除 X vs 添加指向 X 的软链接 | 双方锁 X 节点文件（link 创建需校验目标 `S(X)`/存在；delete 锁 X 并复核引用者） | 串行；delete 先→link 创建目标不存在失败；link 先→delete 在锁内重算引用者看到新 link（force 名单不符→冲突返回清单，不强删） | 不产生悬空 link_target；force 语义保持 |
| S18 | 删除 X vs 加 relation 指向 X | 共享 X node 文件锁（relation 校验 `C(X)`/存在；delete 执行清理） | 串行；relation 先→C(X) 变，delete 清理关系时校验/清理；delete 先→relation 发现节点不存在/冲突不写；无悬挂 relation（清理属内容 patch） | I8（清理需按内容域校验/锁） |
| S19 | 复制 X 子树到 T vs 往 T 加其他子节点 | 共享 T 锁（clone 校验 S(T) 并 patch T.children） | 串行；后到者 S(T) 校验失败→重试合并；新子树与其它子并存；新 ID 冲突重试分配 | I1–I3 |
| S20 | 复制 X 子树 vs X 子树结构变化（移动子树内节点/加孙节点） | clone 校验源子树全部 `S` 并锁源子树节点；结构写锁被改节点；共享该节点 | 结构写先→源某节点 S 变→clone 校验失败冲突/重新快照；clone 先→复制旧一致快照，结构写随后成功 | 不产生半新半旧副本；提交前全量复核 |
| S21 | 恢复 X vs 删除 X（另一路）/再恢复 | 共享 identity:X + trash + parent/root | 串行；一个成功改变 live/trash 状态；另一个锁内复核在 live 或在 trash 状态不符→冲突/幂等返回；不出现 live+trash 同 id | I6 |
| S22 | `renameNodeId` / 批量删除 / 大量导入 vs 任何结构/内容写 | `gate` 排他，所有普通事务 gate 共享（常时无成本） | 维护期间普通提交等待或被拒；完整结束后释放；不会半截状态被并发看到/写入 | 重活不并发；优先简单安全 |
| S23 | 根级节点并发：加根级子 vs 根级改 label 镜像 vs 移动一级节点 | 都锁 map.json（加上节点 node.json） | 根结构写校验 `RS`/patch children；根级 label 内容写校验 `C(X)`/只 patch 对应 mirror label（保留 children）；串行后都成功（若同域结构变化则 RS 冲突重试） | root 双表示一致；I1 |

### 6.4 关键时间线示例

**S06：move(X: A→B) 与 delete(X) 竞争（旧父不能凭空信）**

1. 都在 `X` 节点文件 + 旧/新父文件上加锁（按序）；delete 另有 identity:X。
2. 若 move 先获锁：
   - 复核 X 仍在 A.children、B 存在非 link、无环；patch X.parent=B，A.children 去 X，B.children 加 X；释放。
   - delete 获锁后校验 `S(X)`/`S(A)` 期望：若其读时是旧结构→`S(A)`/`S(X)` 不匹配 → 冲突；若 delete 重试：重读 X 真实父=B，校验 B.children 含 X，从 B 摘除后移 trash。不会从旧 A 再删一遍，也不会 X 留在 A。
3. 若 delete 先获锁：
   - 从 A.children 移除 X，X 目录移 trash（journal 收尾），释放。
   - move 获锁后重读 X 文件已 absent（或 `S(X)` absent）→ 冲突，不写 B.children/X.parent；不会产生挂到 B 的悬空条目。

**S11：可能成环的祖先移动**

- move1（X→Y 下）：锁集合 = {X, oldParent(X), Y, Y 的所有祖先（逐节点）, root/map.json 如涉及}；校验这些节点 `S`；环检测基于锁内从 Y 向上读的 parent 链。
- move2（Z→X 下，Z 是 Y 的祖先）：锁集合 = {Z, oldParent(Z), X, X 的所有祖先, ...}。两者都包含 Z 与 X（或链上交集）→ 串行。后执行者看到的 parent 链已是最新（或校验失败），环检测必能发现 → 拒绝或冲突；绝不写环。

### 6.5 不变式映射（每个场景靠哪条锁/不变量）

- 无孤儿节点：靠公理 C/D/E + 创建事务按"校验父/新 id→写新节点→patch 父引用→journal 收尾"的顺序（或先 staging 再原子发布）+ 启动 normalizer；S14/S15/S07/S08/S06 覆盖跨父/删父竞争。
- 无遗漏节点：靠公理 C（父 children 修改串行 + patch latest + 校验 S 防旧数组覆盖）+ S01–S05/S09/S12/S13/S19/S23。
- 无重复/无双亲/无环：公理 C + F；S10/S11/S12/S04/S05。
- 内容不损坏：公理 B（域字段互不覆盖）+ C01–C12；结构写不写内容字段；内容写不写结构字段。
- 生命周期无幽灵：公理 E（identity）+ C06/C07/S21/S22。

---

## 7. 冲突、重试与接口语义（细化）

### 7.1 自动重试（只限"重读最新后再施加仍正确"的操作，默认最多 2 次 + 抖动）

- 新建节点/笔记/软链接：`S(父)` 变化（如兄弟新增）→ 重读父/root 最新 children、复查 id/重名/新文件 absent 后重试；父被删/变 link → 直接冲突返回。
- 纯字段内容更新：`update_status`/`update_mastery`/`writeGuidance`/单字段 set；锁内重读最新节点只 patch 目标字段，若观察内容域已变且语义不依赖旧字段可重试；否则冲突让模型/用户重读。
- 加 relation：重读两端最新节点只追加/去重（幂等）。
- `reorder` 不自动盲重试（成员集合变化需调用方重新决定）。
- `move/delete/merge/clone/rename-id/saveNote(baseRevision)/applyProposal(restore)`：结构/语义冲突不自动重放，返回冲突让调用方重读重规划（防止基于旧拓扑/旧确认做危险操作）。

### 7.2 冲突返回

- REST：409 `{ error: "version_conflict", code: "VERSION_CONFLICT", conflicts: [{ key, domain, expected, actual, reason }] }`；兼容现有 `expected_revision`（**2026-12-21 拍板：保留全局计数语义**——数值不变、`mapRevisions` 每域事务恰 bump 一次，比较点收敛到域事务锁内，详见 §12-D7）。
- Agent 工具：`VersionConflictError` 在 `wrapTool` 统一转 `ToolResult { success:false, result:"error", display:"...已被其他操作修改，请重新读取后再试", data:{ conflict:true, conflicts } }`（后续可扩展 `result:"conflict"`，需同步前端/SSE）。
- 冲突后模型调用 `get_node`/`search_nodes`/`search_html`/`read_note` 重读，观察集刷新后再重试；不自动重放整个 LLM turn。
- Turn 观察集只记录显式读到的内容/结构令牌；`buildAgentContext` 整图摘要仅 soft。

---

## 8. 崩溃恢复、自检与 Git 兜底

1. **单文件写**：所有内容/结构写都 tmp+rename（补齐 `writeMap`/`mastery.json`/HTML/viz/quiz/wrongbook/trash/inbox/orphan 等直接写点）。
2. **多文件事务 journal**（必须做，因一次结构写涉及 X 父、旧/新父、map.json、目录移动等）：
   - 事务开始先写 `operations/<txnId>.json`（或 `.kw-concurrency/ops/...`，gitignored）：记录操作类型、涉及节点/父、读时/校验令牌、计划写/移动步骤、阶段 `prepared|committed|done`。
   - 写盘/目录移动步骤按 journal 执行；完成后标 done 清理。
   - 启动/进入 map 前扫描未完成 journal：校验当前身份/哈希（沿用节点删除日志/笔记事务风格），按操作语义**幂等完成或回滚**（如 move：完成三处引用/清掉中间态；delete：完成 trash 移动或回滚；create：清理未发布新节点/补父引用）；若对象已变到无法安全恢复 → 标记并返回冲突/告警，不猜测覆盖。
3. **启动/按需 normalizer（树自检）**：
   - 按 `map.json` + 全 `node.json` 计算实际树；检查 I1–I7；
   - 可明确修复：缺 `parent` 字段的补写（以唯一 children 引用为准）、staging/临时目录清理、孤立空目录清理、trash/live 冲突以 journal/identity 判定；
   - 无法唯一判定（多父、环、悬空引用且无 journal）：记录 ERROR/告警，不静默删数据；引导用 Git 历史回退或在只读模式下由用户处理。
   - `map-structure/structure.ts` 现有读结构修复逻辑可复用；虚拟结构索引（若保留作缓存）从 normalizer 同一结果构建，仅作性能缓存，不作为正确性依赖。
4. **Git 兜底**：用户已明确"最差可以用 Git 回退"。每次结构性内容/文件变更后沿用现有 `git autoCommitIfAvailable` 做快照（放在短锁外、数据落盘后），历史回退作为最终人工恢复手段；注意 git commit 本身不在数据短锁内，避免长时间持锁。

---

## 9. 细化本方案的角度清单（推演时实际用了哪些角度）

| 角度 | 关注点 | 本方案推演结果/关键决策 |
|---|---|---|
| A. 数据模型与不变量 | 树长什么样、什么叫"没问题" | 形式化 I1–I8；发现必须明确根级 `parent=null` 与 map.json 双端约定；F8 存量脏数据需 normalizer；定义 Live/Trash 互斥 |
| B. 字段域边界 | 哪些字段进 content/struct/根域；HTML/笔记/relations/link 放哪 | `link_target` 归结构域（决定 link 叶子资格）；`relations`/绑定/guidance/mastery 归内容；`mastery.json` 合并进 contentHash；根 children id/ref/顺序与 label 镜像拆分；页面字节独立 pageHash |
| C. 版本哈希与规范化 | 怎么算、稳定/跨重启/缺失/无 schema 变更 | 语义 JSON canonical（key 排序、数组保序）+ 域前缀令牌 + `absent`；从盘重算不持久化版本字段；不新增 schema |
| D. 物理锁与原子提交 | 乐观之外还必须悲观；锁哪些键、顺序、时长、重入 | 每文件短锁；校验键必须锁；`content`/`struct` 共用 node.json 文件锁但校验不同域；identity 锁；`gate` 读写门；多键字典序；ALS 后台泄漏修复；锁内禁长操作 |
| E. 操作盘点（全入口） | 每个写入口读什么/写什么/校验什么 | 产出 §5 表；发现 create/link/referrers/note create 重名/根镜像/MCP 批量/import/rename-id 等边角需单独写清；工具里直接写 JSON 的收口 |
| F. 并发交错枚举 | 两两操作组合会不会破坏不变量 | 产出 §6 枚举（C/S 系列）；新发现：move 必须锁/校验**新父祖先链**防跨层成环；move 重试必须用真实当前父而非旧参数；delete vs edit 用 identity + 冲突语义；copy 要校源子树全部 S/C；重排只对当前集合置换 |
| G. 生命周期与删除/恢复 | 孤儿、幽灵、回收站、根级 | identity 锁；delete 先/编辑先两序结果明确；delete 先之后内容写不会复活旧路径；restore 校验 trash/live 互斥；删父/删新父与加子/移动枚举 |
| H. 崩溃与多文件原子 | 进程崩在中间怎么办、读中态 | 单文件 tmp+rename；多文件/目录移动 journal+恢复；启动 normalizer 兜底；Git 人工兜底；锁-free 读者可能见中间态但恢复后一致 |
| I. 性能、并发度与体验 | 内容修改尽量不卡；锁时长；重试；哈希开销 | 内容写不校验 S、结构写不校验 C；不同节点/文件完全并行；同节点内容 vs 结构仅共享文件短锁微秒串行不冲突；结构 vs 结构按父/祖先锁冲突重试，可后续分片；哈希 canonical 计算可缓存 `(mtime,size)`（锁内校验以重算为准）；不引入全局结构锁 |
| J. 迁移、缓存与外部系统 | 不改 schema 怎么落地；虚拟索引；导入/导出/git/transfer | 无需数据版本升级（字段仍在文件里，只变校验投影）；虚拟结构索引降级为可选缓存/加速，不作正确性门；外部 bulk 操作走 gate/journal；MCP/transfer/publish 的既有摘要映射到域令牌 |
| K. 接口与可观测 | 冲突怎么返回/记录、版本怎么传 | TurnObservationStore 记录 content/struct/page/note 令牌；REST 409 `VERSION_CONFLICT`+冲突明细；工具冲突结果；保留 `mapRevisions` 轮询兼容；日志记录冲突键/域/holder |
| L. 验证与验收 | 怎么证明枚举没漏 | §10 测试矩阵：域哈希单测、双线程屏障交错枚举（C/S 场景逐条）、随机并发 fuzz + 不变量 oracle、崩溃注入、真 LLM real/E2E；回归既有并发测试 |

> 复核后留下的边界/取舍（2026-12-21 拍板两项已关闭，其余仍待确认）：
> - ~~删除 X 时不校验 `C(X)` 是否符合预期~~ **已拍板：不校验即为定案语义**（编辑先完成则随 X 进 trash；删除先则编辑冲突失败，见 §5.2 删除行）。
> - ~~同级 label 唯一、节点/页面计数上限的约束强度~~ **已拍板：label 唯一扩展到改名路径（硬约束）**；**计数上限为软约束 advisory**（见 §12-D5/F40）。
> - `move` 的祖先链锁范围：`P_new` 一直到 root 的全部祖先（保证环/祖先稳定）为推荐；深度通常很小。
> - 结构 vs 结构是否需要继续细分子树锁（目前按父/祖先锁已允许不同父的部分并发，但共享父仍冲突重试）。
> - 自动重试次数/退避、工具冲突结果字段（`result:"conflict"` 或当前 `error+data.conflicts`）。
> - 缓存（内存结构索引、哈希缓存）的刷新策略与启动重建成本；多进程部署仍不在本方案内（单 backend 架构）。

---

## 10. 验收与测试设计（实现时落盘）

### 10.1 哈希与不变量单测
- canonical/golden：key 顺序/空白不影响；content 字段变化改 `C` 不改 `S`；`parent/children/link_target` 变化改 `S` 不改 `C`；`mastery.json` 改 `C`；map root `RS` vs `RM` 独立性；缺失/`absent`/损坏 JSON；token 域前缀；重启后同内容同 hash。
- 树的 invariant checker（测试 helper）：给定 map 目录验证 I1–I8；供所有并发/fuzz/恢复测试复用。

### 10.2 确定性并发交错（mock/单测，必须覆盖 §6 的 C/S 系列）
用 Promise barrier/测试钩子把操作停在「读后—锁前」「校验前—写前」等点，强制交错顺序，逐条断言最终状态 + invariant checker：
- C01–C12：内容 × 结构/内容/页面/笔记/relation 全部两序；
- S01–S23：同父并发加/删/重排、跨父并发移、move vs delete、move vs 删新/旧父、move vs 加子、环竞争（含祖先链）、delete vs 加子、delete vs link 添加、restore vs delete、根级并发、branch/维护门；
- 每个自动重试操作覆盖"冲突后重试成功"和"重试耗尽返回冲突"；不可重试操作返回冲突且现场不被破坏。
- 断言：无孤儿目录、无悬空 id、无重复入引用、无环、live/trash 互斥、内容字段未被结构写覆盖、结构字段未被内容写覆盖、每节点恰好一个父。

### 10.3 随机并发 fuzz + 不变量 oracle
- 小树随机生成 2–5 层节点；并发池随机执行（带随机延迟）add/move/delete/restore/reorder/clone/content-update/html-edit/relation；允许业务层重试/冲突；所有操作结束后跑 invariant checker 必须全绿，校验无丢失节点/无孤儿，内容更新按各自语义保留（删除先的编辑被拒）。
- 加入崩溃点注入（每个 journal 阶段中间抛错/模拟进程重启），恢复后再验不变量与幂等。
- 随机结构变更 + 内容编辑高并发：断言所有成功的内容更新都保留在最终节点或 trash 中（不丢字段）。

### 10.4 真 LLM 端到端
- Playwright E2E（真后端真 LLM）：
  1. 同图 A 发长执行轮（html-authoring 长生成）未完成时，B 新建笔记 → 201 且 <3s，不出现 `MAP_BUSY`；A 正常完成；两窗口终态一致。**不验**生成内容质量；gate 用 A 未 done，容忍 LLM 抖动重试 1 次。
  2. B 打开节点旧版本编辑，A 会话先修改并保存，B 提交 → 409/冲突提示并刷新后重试成功。**不验**具体合并策略。
- `src/test-real/`（真 LLM + 测试钩子确定性注入）：
  1. 模型 `get_node(X)` 后钩子修改 X 内容，模型 `update_node(X)` → 工具返回内容域冲突，模型重读后成功重试；**不验**措辞。
  2. 模型 `update_node(X)`（内容）与并发 move X（结构）→ 两者最终都生效（label 更新 + parent 新值）；不验模型文案。
- 回归：`cross-func-c6/c7/c11/d6`、`map-service.test.ts`、`note-*`、`mcp-*`、`share-*`、`history-*`、`chat-lock-cc3`、`batch-wake-parent`/`main-agent-executor`、`map-transfer`/`publish-service`；全量 `node scripts/test.mjs smoke`。

---

## 11. 实现路径（供后续落地，不在本次改代码）

1. **基础原语**：`domain-version.ts`（canonicalJson、contentProjection/structProjection/root 投影、域令牌、哈希缓存可选）；`keyed-lock.ts`（file/identity/gate，排序、事务上下文、超时/日志、ALS 后台脱离）；`domain-tx.ts`（withDomainTransaction、VersionConflictError、validate+patch）；`atomic-write` 全覆盖（map/mastery/html/viz/quiz/wrongbook/trash/inbox/orphan）+ 多文件 journal；invariant checker + normalizer（启动/按需，处理 F8 缺 parent 等）。
2. **服务层收口**：`MapService` 写方法拆成 `commitNodeContent` / `commitNodeStructure` / 组合事务；所有直接 `writeJson/writeFile` 与旧整对象回写改成锁内重读 patch；`node.parent` 创建/移动恒写；`link_target` 归结构 patch；根 label 镜像 patch；HTML/notes 加 identity；delete/restore/permanent-delete 走结构事务+journal；报告/工具层 multi-call 合并进事务方法。
3. **Turn 观察与接口**：`TurnObservationStore` 记录 content/struct/page/note 令牌；读工具 observe、写工具校验对应域；`wrapTool` 冲突转换；REST/MCP 版本字段与 409 映射；`buildAgentContext` soft。
4. **移除旧锁**：撤 `chat-send-routes` 整轮 `withWriteLockTimed`（git pre/post commit 移出数据锁、后置/异步）；撤 `NoteService.withMapLock`；转换 note/REST/MCP；统一/退役 `knowledge-maps/locks.ts` 与主 `WriteLock`（只剩 `gate` 维护门与短锁）。
5. **重型操作**：`renameNodeId`/批量删除/大规模导入/git revert 走 `gate` 排他 + journal + normalizer；可选内存结构索引作为缓存。
6. **测试**：按 §10 逐层补齐，先单测/交错矩阵，再 fuzz/崩溃，再 E2E/real，最后全 smoke/release 回归。

---

## 12. 审计（2026-12-21，对照工程代码）

> 本节由三路独立审计对 `packages/backend/src/services/map-service.ts`、`services/map-structure/structure.ts`、`packages/shared/src/schemas/map.ts`、锁实现（`concurrency/write-lock.ts`、`knowledge-maps/locks.ts`）、`services/notes/`、`agents/tools/`、`routes/` 的逐项核对交叉验证产生。结论先行：**总体方向成立**（扁平文件 + 域哈希 + 短锁内 patch + journal 与既有 `node-delete-operation` journal、`HtmlObservationGate`、笔记 CAS 先例同构，是本工程成本最低的正确形态）；但原文在锁集计算、写盘器现状、恢复时机等处有 **8 个 P0 级缺口**（静态锁集可被三操作交错击穿成环、写盘器强制刷新 `_version` 使域隔离承诺落空、restore 现状造孤儿、双锁域无合并路径、撤整轮锁连带 session 互斥无替代等），且复杂度高于"地图结构少、写频率低"的实际需要。评审维度见 §12.1，问题清单见 §12.2（F1–F38），补场景定义见 §12.3（D1–D12），分期建议见 §12.4，测试补充见 §12.5。

> **拍板记录（2026-12-21，用户定案，覆盖本节在此之前的审计建议）**：① 同级 label 唯一扩展到改名路径（硬约束，D5）；② 删除必清 relations（D9 选 A）；③ `expected_revision` 保留全局计数（D7，否决按资源映射）；④ 子代理不豁免观察校验、`pageHash` 定死整文件 sha256（F21/§2.5）；⑤ 节点数上限为软约束 advisory（F40 选 A）；⑥ 删除不校验被删节点 `C(X)` 为定案语义（§5.2 删除行、D9）。下文 F/D 条目中与此冲突的"审计倾向/推荐"表述以此处为准。

### 12.1 评审维度（判断本设计正确性该看什么）

| # | 维度 | 看什么 | 本设计状态 |
|---|---|---|---|
| V1 | **不变量完备性** | I1–I8 是否覆盖真实树语义；谁是结构真相源 | ⚠️ 见 F1：真实读侧以 children 索引为准、parent 只是派生/待修指针，I1 的双端一致在 F8 修复前不成立 |
| V2 | **字段域划分** | 每个语义变更涉及的全部文件/字段是否都在同一事务校验集内 | ⚠️ 根镜像、mastery 合并、relations 双端、html 绑定+文件本身均正确列入，但"删除清理 relations"与现状两条删除路径不一致（F8） |
| V3 | **锁集可计算性** | 锁集是否能在**加锁前**确定；依赖"扫全图发现的对象集"（引用者、子树、兄弟、祖先、relations 持有者）如何防幻读 | ❌ 原文未定义（F3/D1）——本设计最核心的洞 |
| V4 | **死锁自由** | 全局锁序（含 gate、跨图、catalog、嵌套事务、git 锁的退场） | ⚠️ gate 先行规则有跨图死锁面（F10/D8） |
| V5 | **冲突语义一致** | 同一个写操作到底是 CAS（基于旧观察拒绝）还是盲 patch 最新；原文 §4.3/§5.1/§7.1 三处表述互相矛盾 | ❌ 未定义（F4/D2） |
| V6 | **崩溃原子性** | 多文件事务的中途崩溃：journal 提交点、步骤幂等、恢复时机与排他、进程内异常补偿 | ❌ 只写了阶段名（`prepared|committed|done`），无每操作步骤表（F5/D3）；可复用 `node-delete-operation.ts` 先例 |
| V7 | **读者一致性** | 无锁读者在多文件事务中途看到什么；导出/clone 这类"把读物化成副本"的读者算不算违规 | ⚠️ 原文埋在 §8 一句带过（F11/D6） |
| V8 | **活性/公平** | 重试是否终止、假冲突率、gate 写者是否饿死、锁等待上限是否统一 | ⚠️ §7 有重试上限，但假冲突来源（mastery 并入 content、全局 `expected_revision`）未量化（F13/D7） |
| V9 | **与现有代码契合** | schema 默认值填充/未知字段剥离、mastery fail-open 读、写盘时的 `_version` 强写、187 处 `withWriteLock` 的 ALS 重入依赖 | ⚠️ 原文默认"重读最新对象 patch"即可，但现有 `readNode` 是 schema-parse 合并对象，不能直接当 patch 载体（F6/D4） |
| V10 | **迁移可达性** | 双轨期（新旧锁并存）如何互斥；撤整轮锁的**顺序**约束（谁先撤会裸奔） | ❌ 原文 §11 只有终局无双轨机制（F14/D11） |
| V11 | **复杂度预算** | 部件数（5 种令牌+keyed 锁+gate RW+journal+normalizer+观察集+三套接口映射）与"结构写少、地图小"的现实是否匹配；能否分期只引入必要件 | ⚠️ 建议分期（F16/§12.4） |
| V12 | **可测性** | 枚举能否落成确定性交错测试；不变量 oracle 是否可独立实现 | ✅ §10 已强；§12.5 补 D 系列场景 |

### 12.2 问题清单（按严重度；证据为当前代码）

#### P0（不补定义就实现必出事）

- **F1 `parent` 指针现状不可信，`structHash` 与锁集发现建立在它上面。** `addNodeInternal` 不强制写 `parent`：`fullNode` 用 `{...node}` 透传调用方字段（`map-service.ts:675-688`），多数生产调用方自带 parent，但漏传方实存（`mcp-batch-routes.ts:142-146` 只传 id/label/status、`sub-agent/page-gen-spec.ts:417-423`、`learning-prebuild-service.ts:493,794`、`initUser:2637-2645` 只传 id/label）盘上即无 `parent` 字段；移根/克隆根路径显式写 `parent: undefined`（`map-service.ts:1259,1404`）。读侧真实规则是"children 索引为准、parent 仅补缺"（`structure.ts:178-228` 的 `buildChildParentIndex`/`findParentId`，`readMapStructure:86-152`）。后果：① 存量大量节点的 `S(X).parent=null`（投影为根）与真实位置不符，move 按 `S(X)` 校验会误判；② 按 `node.parent` 找旧父来定锁集会漏掉真实旧父（`moveToTrash:1913`、`renameNodeLabel:1062`、`restoreFromTrash:2008` 都在直信 `node.parent`，是现存 bug 面）；③ clone 的子节点 `parent` 由 `sourceNode.parent` 派生（`map-service.ts:1404-1405`）同样失真。**结论：`parent` 恒写 + 存量 normalizer 必须前置为 Phase 0（§12.4），且在修复完成前，任何按 `parent` 发现锁集的路径都禁止上线。** 真实父的判定一律走 children 索引（现成先例：`moveNode:1251-1256` 的 `findParentInSnapshot` 双来源清理）。
- **F2 根级 `parent` 磁盘表示与 schema 冲突（已在 §1.2-1 就地修正）。** `parent: z.string().optional()`（`shared/schemas/map.ts:207`）拒绝 `null`；原文"归一化为 null"若读作落盘值会让全图读崩。投影用 `null`、落盘用缺失，两者必须分开写明（已改）。
- **F3 锁集发现的 TOCTOU/幻读未定义（§12.3-D1 给协议）。** move 的真实旧父+新父祖先链、delete 的引用者（link）与 relations 持有者、clone 源子树、restore 连带 trash link、批量删除子树、笔记同级查名——对象集都依赖全图扫描，扫描结果与加锁之间可被插入新成员。原文 §4.2 假设锁集开事务前已知，§6 公理 F 的"祖先链锁住即稳定"只在锁集正确时成立。逐个场景：S11（祖先链算错即漏锁）、S17/S18（复核引用者名单若不在锁内全量重算则漏新引用者）、§5.2 clone/restore/batch 各行均同此洞。
- **F4 CAS 与盲 patch 语义自相矛盾（§12.3-D2 给矩阵）。** §4.3 说写工具带 turn 观察令牌校验，§5.1 表注"操作自身重读可只做前置"，§7.1 又说纯字段更新可"锁内重读只 patch 目标字段"自动重试（盲写）。三者决定了冲突率与丢更新语义，必须逐操作拍板，不能留到实现时各自决定。现状先例是分立的：`edit_html` 是强 CAS（`HtmlObservationGate`，`agents/html-observation.ts:120-145`，且现有 `lenientNoRecord` fail-open 分支），笔记保存是 CAS（`baseRevision`），而 `update_node/update_status`（`map-tools.ts:893`、`map-service.ts:1039-1047`）是锁内整对象盲写。
- **F5 journal 只有阶段名、没有恢复语义（§12.3-D3 给规则）。** §8 的 `prepared|committed|done` 未定义：提交点在哪一步、journal 是否存新文件内容 payload（create/clone 的新节点文件崩后靠什么重放）、进程内某一步抛错（非崩溃）谁补偿、恢复在启动时以什么排他性跑、恢复期间普通事务能否进入。正面先例已存在：`services/map/node-delete-operation.ts:99-234`（日志先行、身份哈希复核、幂等补齐 `ensureNodeTrashed:1947-1981`、重启钩子 `recoverExistingDeleteOperation:237`）——新 journal 应是它的多操作泛化，而不是从零设计。

#### P1（语义与现状不符，或体验/正确性边角）

- **F6 patch 载体必须是原始 JSON，不是 `readNode` 的合并对象。** `readNode`（`map-service.ts:361-383`）做 schema.parse（默认值注入+未知字段剥离）并把 mastery 字段合并进同一对象；`writeNodeInternal`（:424-447）再拆分、强写 `_version`。直接拿它 patch 会：① 抹掉未知/新字段；② mastery 不可读时 `readNode` fail-open 返回空 mastery（:378-381），盲写即清空 mastery（原文 §2.2 说"不可读→错误"，与读侧现状相反，两者须分开：读 fail-open、写事务遇不可读必须拒绝）。修法见 D4。
- **F7 restore 现状造孤儿（已在 §5.2 表就地修正）。** `restoreFromTrash:1996-2017` 先移目录、父缺失只打日志仍删 trash 条目并返回成功——原文"按现有 skipped 语义不制造悬空"与代码不符。新语义：父不存在则不进入恢复（目录不动），返回冲突+`skipped`。
- **F8 删除有两条语义不同的路径，原文混为一行。** REST `deleteNode`（`map-service.ts:2171-2206`）不清理任何节点上的 `relations`；Agent 路径 `deleteNodeWithOperation`（`node-delete-operation.ts:211-228`）+ 工具层才清理（`cross-func-g1-relations-cleanup.test.ts:15`）。另注意 `deleteNode` 对每个引用 link 的处理是连带移 trash（force 名单），原文 §5.2"引用者按 force 名单复核"与此一致但未写明连带细节。决策点：统一为"删节点必清 relations"（则锁集含全部 relations 持有节点，D1 协议处理幻读）还是"声明 relations 容忍悬空、清理降为后台修复"（二选一，见 D9）。
- **F9 同级 label 唯一只是笔记域约束，且有幻读面。** 查重仅存在于笔记三处（`note-service.ts:173,662,1129`，当前靠整图锁保证快照一致）；`renameNodeLabel` 与通用 `addNode` 不查重——新模型下改名与建笔记并发可各造一个同级同名（查重读的是改名前快照）。D5 给定义：要么 label 变更类操作一律锁父文件并在锁内查重，要么明确声明该约束仅 advisory。
- **F10 gate 顺序与公平（已在 §4.1 就地修正）。** 原"先 gate 后字典序"在跨图事务中不是全序；gate 读写锁无防饿死会让 `rename-id`/git 回退饿死；嵌套 `withDomainTransaction`（服务互调，如 `createNote→addNoteNode`，`note-service.ts:213`）的取锁规则原文缺失。全仓现有 `withWriteLock` 引用达 187 处（grep 含实现与测试，生产写路径普遍经 ALS 重入存活，`write-lock.ts:121-123,253`）——新模型必须给出等价但不可泄漏的事务上下文（ALS 只存事务对象、后台任务在干净上下文启动，`background-batch.ts:184` fire-and-forget 是已知泄漏点）。
- **F11 读者一致性未定义（D6）。** `readFullMap`（`map-service.ts:484-598`）按 children DFS 且不可读节点静默跳过：move 中途读者会看到"双亲出现/整棵子树消失"瞬态；导出（`cross-func-d6` 已知）会把瞬态物化成 ZIP。原文 §3 只保证"事务完成后"不变量，§8 一句带过。须明确：瞬态可见是否可接受（建议：页面读接受、导出/clone 必须走一致快照路径）。
- **F12 `html_files` 有存储值与读时派生值两个真相。** `readFullMap`/`readMapStructure` 用目录扫描覆盖 `html_files`（`map-service.ts:518,540-548`、`structure.ts:88-99`），而 `addHtmlFiles` 明确"只登记本次文件名、不做重扫升格"（`map-service.ts:739-741`）。以派生快照为 patch 输入会复活孤儿页。D4 规定：写事务一律以原始 `node.json` 为准，派生值只供展示。

#### P2（复杂度与边角，建议简化）

- **F13 mastery 并入 contentHash 的假冲突。** 只改 mastery 的操作（quiz/状态同步）会让并发 label 编辑假冲突、反之亦然（§2.2 已知取舍）。地图小、频率低可接受，但应在冲突计数里可观测；若上线后假冲突率高，拆 `masteryHash` 是最便宜的后置优化（D2 矩阵预留）。
- **F14 双轨期互斥缺失（D11）。** 逐路径迁移期间，未迁移路径用旧整图锁、新路径用域锁，两把锁互不感知 = 同文件裸并发。必须在域事务里过渡期同时短持旧图锁（毫秒级），全部路径迁完才摘。
- **F15 clone 的锁内工作量。** 现状 clone 在整图锁内拷全部 HTML（`map-service.ts:1427-1434`，且 `writeFile` 非原子）。原文 §5.2"锁外快照+锁内复核"方向对，但须补 staging 目录规范（避开 `NODE_ID_RE`/只认 `node.json` 的扫描，`structure.ts:73`）与快照撕裂检测（D3/D6）。顺带修正 clone 子节点 `parent` 派生（F1③）。
- **F16 复杂度偏高，可分期（§12.4）。** 内部服务写路径的正确性主要由"物理锁+锁内复检+patch 最新"保证，域哈希令牌的不可替代价值只在**跨 LLM/用户思考时间**的决策（turn 观察、REST 保存、MCP）；全量令牌化是把简单问题做复杂了。`readFullMap` 的 `(mtime,size)` 哈希缓存（§9-I）也建议首期不做，锁内重算即可（文件 KB 级）。

#### 补充发现（锁与入口全景审计，2026-12-21 并入）

- **F17（P0）三套锁域无合并方案。** 主 `WriteLock`（`concurrency/write-lock.ts:82-321`）、`knowledge-maps/locks.ts:15-65` 的 Promise-chain 锁（per-map+catalog，与主锁**完全不互斥**，preview-service 三入口在用：`:410/:553/:652`）、git `COMMIT_LOCKS`（`git-state-service.ts:245-264`）三域并存。§11.4"统一/退役"必须落成迁移清单：preview/publish 的 `withMapLocks` 调用点改走 keyed 锁的 gate/file key（catalog 锁并入同一字典序集合），否则双锁域竞态在新模型下原样保留。豁免清单须明示：settings 锁（`config-service.ts:84,104`）、task-batch 锁（`task-batch-service.ts:94-98`）、batch 终态标记锁（`batch-terminal-followup.ts:211,425`）可保留独立实例（不在树不变量内），但"退役 WriteLock 类"不得连带误伤它们。
- **F18（P0）撤整轮锁连带撤掉 session idle 互斥，无替代物（D12）。** `batch-wake-parent.ts:88-113` 的"idle 判定→抢锁→超时退化回推"与 `main-agent-executor.ts:44-58` 的 idle+确认哈希复核，其 TOCTOU 兜底就是整轮锁；撤锁后 wake/handoff turn 与用户新消息可同 session 并发，`chat-service.ts` 的会话文件 RMW 直写（`:242,263,509,602`）直接竞态。§5.3 后台批次一行未覆盖。
- **F19（P0）keyed-lock 必须全局单例注册。** 代码中大量 `new MapService(dataDir)`（`agents/tools/context.ts:212,362,409`、`guard.ts:356` 等），现状靠 `WRITE_LOCKS_BY_DATA_DIR` 全局表共享（`map-service.ts:88-101`；task-batch 同形态事故史见 `task-batch-service.ts:32-38`）。keyed-lock 若做成实例字段即锁不互通。红线：按 `path.resolve(mapKey)` 全局注册单例，`mapKey` 归一口径（相对/绝对/尾斜杠）统一。§11.1 须写此条。
- **F20（P1）§5.3 遗漏直写入口清单**（须逐个点名收口或明示豁免）：工具直写 mastery.json 两处（`map-tools.ts:404,453`，自称靠整轮锁安全）；viz 直写+孤儿清理（`html-tools.ts:597,613-617`）；`quiz-evaluate.ts:358-393` 三文件非原子链（第二段 `writeNode` 父节点整对象在锁外覆盖，撤整轮锁后与结构写直接撞——§8/I8 的现存违反点）；`map-merge.ts:175,193`、`learning-tools.ts:575`、`selfcheck-repair-tools.ts:207` 裸写；note proposal 无锁 RMW（`note-service.ts:748-775`）与 `markProposalReady` 在整轮锁释放后调用（`chat-send-routes.ts:501-507`），撤锁后该次序防线消失、proposal 状态机并发须另行定义；`note-history.ts:379-415` 锁内 git commit（D10 须覆盖）；git 零锁入口 `checkoutBranch:542`、`cleanUncommittedWorkingTree:665` 与公开裸调的 `restoreSnapshot:704`；启动域直写群 `data-migrators.ts`（约 30 处）、`layout-migration.ts:122+`、`legacy-import.ts:281`（须归 gate 或限定为启动前单写）；`learning-plan` 的 delete detach 联动（`map-tools.ts:714`，best-effort 语义须进 delete 行或显式声明）。
- **F21（P1）TurnObservationStore 是新建子系统而非接线。** 现状只有 `HtmlObservationStore/Gate`（`agents/html-observation.ts:63-150`）：SHA1、只对 body（head 变化不触发，与 §2.5 整文件 sha256 口径未拍板）；`get_node/search_nodes` 零 observe；子代理经进程级单例 store 事实继承观察记录（`:143-145`），与 §5.3"不继承"相反。**已拍板（2026-12-21）：子代理不豁免——强制观察校验；哈希口径定死整文件。** 细则：① 子代理（`runSubAgent` 各类）持**自有 TurnObservationStore（空起）**，全部读工具在子代理内同样埋点 observe，写工具按 D2 矩阵以子 store 令牌做 CAS；② 现行进程级单例 store 回退（`:143-145`）**废弃**——无 turn store 的调用方一律 fail-closed（CAS 类写无观察记录直接拒绝并提示先读，取消 `lenientNoRecord` fail-open 分支用于 Agent 路径；仅系统内部确定性写如迁移/guidance 回写不在此列，按 D2 盲 patch 类处理）；③ `pageHash` 统一整文件 sha256（§2.5 已定死），body-only SHA1 与 head/body 分离口径废弃；④ 父子 store 不合并：子代理完成后的观察不回填父 turn（父按 D2 首行 CAS 校验、过期自会冲突重读）。§11.3 的工作量按"读工具 10+ 出口埋点（含子代理路径全覆盖）"估，子代理路径漏埋一处即在探针测试中因 fail-closed 暴露。
- **F22（P1）多进程/CLI 残留面（D11 补）。** `scripts/archive-orphan-pages.ts:93` CLI 进程与运行中 backend 同写一目录时内存锁完全无效；双 backend 实例同 `DATA_DIR` 时 §4 公理 A 破产。须二选一：启动单实例锁文件保证单写进程（desktop fork 场景同理），或明示 unsupported + 启动 fail-fast。现状锁注释已有此约定的先例（`locks.ts:10`、`catalog-service.ts:10-11`），新模型应升格为可执行约束而非注释。
- **F23（P2）keyed 锁等待语义细化。** 排序依次获取是 hold-and-wait：等 key2 时持有 key1，队首阻塞同 key 全部操作；中途超时必须整集回滚释放（原文只有 finally 释放，无回滚语义与超时值）；现有三档等待（chat 60s/note 10s/batch 10s）须收敛为 D10 的统一口径（**排队**超时还是**持有**超时须写明，现行 `withWriteLockTimed` 是前者，`write-lock.ts:100-105`）。

#### 算法审计补充发现（F24–F38）

- **F24（P0）三操作交错击穿公理 F/S11（原文两两枚举漏检）。** 构造：root→A→Y，X 在根下，D 为 X 后代。T1 move(X→Y) 锁外算链 {Y,A,root} 后等待；T2 move(Y→Q) 借共享 Y 锁串行先行，把 Y 链改写为 Y→Q→An→root（Q、An 不在 T1 锁集内）；T3 move(An→D) 锁集与 T1 无交集，后行提交 An.parent=D。T1 环检通过（链中无 X）后写 X.parent=Y → 环 X→Y→Q→An→D→X，破 I4。两两组合各自有交集照样漏。**公理 F"必能发现环"在静态锁集下不成立**，修法即 D1"复核发现集外成员→整集释放重算"（D1-3 的两遍走链只是撕裂检测，不能替代集外判定）；§6.4 S11 时间线须按此改写。
- **F25（P0）写盘器强制刷新 `_version` 击穿 C01。** `writeNodeInternal` 每次写强制 `_version=effectiveDataVersion`（`map-service.ts:446`，mastery:469、map:354 同），而 `_version` 进 contentHash（§2.2）：结构写顺路刷新后，并发改 label 持旧 `C(X)` 必假冲突，C01"都成功"落空。拍板：**`_version`、`_migration_failed` 排除出全部域哈希**，patch 写盘器原样保留读到的值不覆写。§2.2/§2.4 就地修正。
- **F26（P0）公理 B 前提须升为前置条件。** 现 `writeNodeInternal`（`map-service.ts:424-480`）无条件双文件整写；§5.2 move/clone 锁集不含 `mastery.json(X)`，复用旧写盘器即以旧合并对象覆写并发 mastery 更新（破 I8）。§11.2 拆分须列为 §5 各行上线前置。另 quiz/wrongbook 行"identity 可选"删除：`writeQuizEvaluation`（`:1520-1525`）含 `ensureDir`，与 delete 不相交时在活路径重建幽灵目录（破 I7）——**凡写节点目录内任何文件，identity 锁强制**。
- **F27（P1）`rootMetaHash` 无消费者，建议删除。** §5 全表无操作 validate RM，且 childLabels 按 children 顺序成对（加子/重排都改 RM），日后给镜像行补 RM 校验必大面积假冲突。根镜像靠 `map.json` 文件锁+锁内复核"条目仍在"（条目被 move 先行删除时跳过镜像、**禁止复活条目**）；写入顺序定死 **node.json 先、map.json 镜像后**（沿现 `renameNodeLabel:1057-1069` 序），两写同处一个 D3 journal 事务（`ensure-*` 步：写 node label、条目在才回填镜像），崩溃窗口读者见"新 label+旧镜像"为可接受瞬态（D6），恢复以 node.json 的 label 为准回填。§2.4 RM 定义就地标注删除决策（保留仅作诊断指纹则须明示不参与校验）。
- **F28（P1）派生主页面副作用不在 I1–I8 内。** 展示页由磁盘文件集派生（`map-service.ts:518-548`），写入字典序靠前的新页文件即改变用户所见页而无任何哈希/I 项变化。现 `addHtmlFiles:761-769` 的 `BindingChangeError` 前置检查须写进 §5.1 页面行并在锁内对最新文件集复跑（D6）。
- **F29（P1）批量删除必须强制 gate 排他。** §5.2"gate（或锁删除集）"二选一的后者被三操作交错击穿（锁外算集后深处新插入节点不在锁集内，与其 HTML 编辑并发写进将删目录；确认集被静默连删扩大）。拍板：子树/批量删除强制 gate 排他，锁内重建集与确认集不一致整单冲突。另现 `batchPermanentDelete`（`map-service.ts:2571-2624`）是**永久删除非移 trash**、先删目录后逐项更新父/map 且吞错、按删除集报全量成功——§5.2 该行描述错误，且 journal 化后须如实回报部分失败。
- **F30（P1）clone 源校验缺 pageHash 与笔记 revision。** HTML 字节、笔记正文均不进 C（§2.2/§2.5），只验源 S+C 可产出"绑定旧、字节新"的撕裂副本（S20 仅两操作成立）。validate 集补源各页 `pageHash` + 笔记 revision；快照落 staging（D3-6）、发布段短锁——"毫秒级"声明对 clone 改述为"准备段无锁、发布段短锁"。现 clone 实现另有吞错半成品报成功、不复制 viz、mastery 二次覆写为仅 `{_version}`（`map-service.ts:1428-1462`），收口时一并定性（失败即整单失败、不吞错）。
- **F31（P1）create 类缺幂等键。** §7.1 重试只谈复查 absent；"已提交响应丢失→同 id 冲突→换新 id 再建"与派生 id 路径（`addLinkNode:2095-2101`、`allocateNodeId`）重试必产新 id → 语义重复节点。笔记路径 `requestId` 幂等先例（`note-service.ts:151-162`）须推广到 create/link/clone：带键同参重试返回原结果，不带键则"已存在返回现行快照"。
- **F32（P1）normalizer"唯一引用"须定死，且无现成先例。** `structure.ts:134-152` 只有 parent→补 children 的反方向读快照先例（不落盘）；children→回写 parent 须新写并定计数口径：计 `map.json` 根引用否、link 父排除否、多父→整图拒绝还是逐节点跳过；`readMapStructure:110` 表明 parent 缺失目录永不被准入，落盘修复必须先于一切读路径。环检同步改走合并索引：`wouldCreateCycle`（`agents/path-guard.ts:192-206`）只沿裸 parent、F8 节点链断裂必漏检。
- **F33（P1）跨字段 schema 约束无域归属。** `node_type×link_target×note_uid×html_files` 互斥（`shared/schemas/map.ts:249-266`）：内容写改 `node_type`、结构写写 `link_target` 各自哈希无异常、合并对象却非法。规则：**一切 patch 提交在锁内对合并后对象跑全量 schema+交叉约束复核**，非法整 tx 拒绝。公理 B 加注：字段不覆盖 ≠ 约束不耦合。
- **F34（P1）journal 恢复只准在 listen 前。** 现先例 `runStartupMaintenance` 在 `app.ready().then` 异步触发（`server-main.ts:154-174`）、HTTP 已服务，恢复与在途事务可并发——新模型禁止：listen 前同步恢复完毕、按图 gate 排他；请求路径禁止惰性恢复。D3-5 据此收紧。
- **F35（P1）§5 是目标协议非现状，须在表头声明。** 现状所有经 `writeNode` 的写都整对象重写内容+mastery+`_version`（G1），多处原语（`moveToTrash:1894`、`restoreFromTrash:1984`、`permanentDelete:2036`、`inbox/orphan` 写入方）自身不加锁靠调用方/整轮锁。逐行最大偏差三例：`edit_html` 经 `addHtmlFiles` 必写 node.json（与 §5.1"不改 node.json"相反）；`addHtmlFiles` 从不设 `primary_html_file`（仅 adopt/backfill 写）；`batchPermanentDelete` 永久删非移 trash（F29）。§5 表头加注"现状写集见 §12，列内为目标协议"，实现 checklist 逐行勾对。
- **F36（P1）LLM 改名主路径不更新根镜像。** `update_node` 工具（`map-tools.ts:851-894`）不走 `renameNodeLabel`、不更新 `map.json` 根镜像；`renameNodeLabel` 本身在 `parent="root"` 时也不更新（`map-service.ts:1062`）。§5.1 一级 label 行须覆盖工具路径并将镜像 patch 收口到服务层一次（与 F27 的"条目复核后 patch"合并）。
- **F37（P1）第二批漏列入口。** inbox 三方法（`addToInbox:2335` 无锁 RMW、`moveFromInbox:2345` 先删条目后建节点、崩溃丢节点）；orphan 三写入方（`detectOrphans:2411` 名读实写整文件、`recordOrphanLink:2384`、`clearResolvedLinkOrphansFor:2397`，后者被 `addNodeInternal:717` 内嵌调用）；`ensureNodeTrashed:1948` 是 moveToTrash 的幂等修尾器（§5 未定义，D3 步骤表须收编）；`initUser:2629` 且 `readFullMap:494-499` 缺 map.json 时自动建图——读有写副作用，须定性为 gate 一次性初始化、禁止读路径隐式写；`services/map/primary-backfill.ts:65` 绕 MapService 直写 node.json；guidance 生成 in-flight 锁与生成快照错位（`getOrGenerateGuidance:1678-1751`，§5.1 guidance 行未定义，生成完成回写须 CAS 或显式丢弃过期生成结果）；`createWrongbookNode` 双版本（`map-service.ts:1814+` 与 `wrongbook-aggregation.ts:155+`）；归档回滚仅内存列表、崩溃不可恢复（`archiveHtmlFiles:930-946`）。
- **F38（P2）哈希归一化补空串与旧版口径。** §2.3 的 `normalizeParent` 漏 `""`（现状形态含空串），`link_target: ""` 同样须归一为 `null`（`isLinkNode` 空串判负，`shared/schemas/map.ts:271-273`，`upgradeSingleNodeData` 已归一）——公式只写 `?? null` 会把 `""` 与 `null` 算成两个哈希。旧版 schema 文件（<V7 无 guidance 等）：D4 的 raw JSON 投影口径天然回避"按哪版 parse"，须在 §2 明示哈希不经任何 schema parse。

#### 复查补记（F39–F42，整合后逐项核对三路审计原文时发现的遗漏）

- **F39（P1）AbortSignal 与 `queued` 语义的命运。** 现整轮锁的排队中止（`write-lock.ts:107-113,186-214`）与 chat 路由 `queued` SSE（`chat-send-routes.ts:489-498`）都是整轮锁的附属物，撤锁后须重新定义：① turn 不再排队等图锁，`queued` 事件只在**单个域事务**等待超阈（如 >1s）时发，且语义为"本次写入在排队"而非"整轮在排队"；② AbortSignal 在域事务**排队期**取消该次写入（沿现语义），**持锁后 abort 仍无效、工具跑完**（现设计，`write-lock.ts:190-191` 明示，保留）；③ `batch-wake`/`main-agent-executor` 以 `lock_timeout` 驱动的 `retry_wait` 回退改为以 D12 会话租约接管失败驱动，超时常量随之迁移。另：TurnObservationStore 为纯内存、重启即失，turn 短命可接受，此点显式声明（不做持久化）。
- **F40（P1）计数上限的幻读与定性。** `maxNodeCount/maxPageCount` 现检查在工具层锁外读全图（`map-tools.ts:191-212`）：上限 5000、现 4999 时两个并发 create 都放行 → 5001。原文 §3/§9 只列"advisory 待拍板"。**已拍板（2026-12-21）：选 A——软约束 advisory 定案。** 并发下可越界（4999 时双放行至 5001 为接受行为）、超限只告警不拒绝写入、不为计数引入全图扫描锁；Phase 0 起在工具参数描述中明示"上限为软约束、并发下可短暂越界"以免模型误判为硬顶而拒绝合法操作。硬上限方案（B，锁内全图复核）不做，留作将来产品硬顶需求时重议。
- **F41（P1）restore 的 id 复用覆盖。** 现 `moveToTrash/restoreFromTrash` 均 `overwrite:true` 移目录（`map-service.ts:1910,1996`）：同 id 已在 live 重建时 restore 旧件会直接覆盖活节点目录，§12.2-F7 的修正须含此条——restore 前以 identity 锁复核"live 同 id 不存在"，存在即整单冲突（禁止覆盖）；I6"互斥"因此从名字层面落实到操作层面。
- **F42（P2）同父高扇出下自动重试耗尽与 S01 承诺的差距。** §7.1 自动重试上限 2 次：N=4 并发同父 create 时每次成功都改 `S(P)`，第 3、4 个重试耗尽必冲突，与 §6-S01"最终都在（或返回冲突）"及 §0"尽量不卡"的表述须对齐。补口径：create 类重试上限按等待退避放宽，或改为锁内链式追加（锁内基于最新 children 直接追加、仅重名/id 冲突才重试，后者使同父创建本质无失败重试，推荐）。§10 测试须含同父 4 路并发 create 用例断言 4 子俱在（或按拍板语义断言部分冲突）。

### 12.3 补充定义（D1–D12，实现前拍板）

#### D1 锁集发现协议（解决 F3：先发现、再加锁、锁内复核、多出的作废重跑）

凡锁集依赖全图扫描决定的操作（move/delete/clone/restore/batch/查名/祖先链），统一走三段式，**禁止"扫完直接按扫描集加锁后开工"**：

1. **发现（无锁快照）**：读出候选锁集 + 每把锁对应的期望令牌（域哈希/absent）。快照允许撕裂，仅作猜测。
2. **加锁并复核**：按 §4.1 全序获取候选集；在锁内**重新推导**真实对象集（真实旧父、引用者、子树成员、祖先链、兄弟集）并逐项比对：
   - 新推导集 ⊆ 已持锁集 且 全部期望令牌仍等 → 继续；
   - 出现**集外成员** 或 令牌不符 → **释放全部锁**，以新快照重跑发现（上限 3 次，之后返回冲突）。不允许在持锁状态下追加任意新锁（破坏全序）。
3. **已持锁的复核读必须基于最新盘面**，包括祖先链：沿 `parent` 指针走链时若链上节点不在锁集内，其指针可能中途变更——用"走两遍链、两次结果不一致即作废重跑"兜底，或为链上节点补期望 `S` 并在冲突时重跑（二选一，前者更简单）。

由此 §6 公理 F 改为陈述的成立条件：move 的锁集含 X、旧父（真实父，由 children 索引判定）、新父、新父祖先链，且复核段确认该集完备时，环检测结论才有效；S11 场景在第 2 段被"集外成员→重跑"闭合。**三操作反例（F24）是本协议存在的理由**：T2 先行把新父链延伸出锁集、T3 再打新链尾节点尾部，两两枚举无交集漏检，唯有"锁内重推导集与锁集求差、差非空即整集释放重跑"能闭合——§6.4 的 S11 时间线须按 F24 改写（原文"必能发现环"结论作废）。同理祖先链走链须用合并索引（`buildParentIndex` 先例），禁止裸 `parent` 链（F32）。delete 的 relations 持有者/引用者同理（持有者由 `add_relation` 两端锁保证：新持有者写入必锁目标，故复核段扫描结果若新增成员，其写入者当时必然在等目标锁，复核重跑即可收敛）。

#### D2 CAS / 盲 patch 操作矩阵（解决 F4）

原则：**决策跨越了 LLM/用户等待的写 = CAS；同一次调用内读-判-写的写 = 盲 patch 最新（但判定条件必须在锁内复检）。**

| 场景 | 模式 | 依据 |
|---|---|---|
| Agent 工具基于 turn 内先前 `get_node/search_*` 的观察再写（update/move/delete 的参数来自旧读数） | **CAS**：turn 观察令牌在校验集内，不符→冲突，模型重读后重试（非自动重放） | 防止模型按过期拓扑拍板（§6 枚举的语义来源） |
| 工具内部一次性读-改-写（`update_status`、`add_relation` 追加、`reorder` 置换校验） | **盲 patch**：锁内重读最新、复检语义前置（置换合法性、去重幂等），只 patch 目标字段 | §7.1 自动重试只适用于此类 |
| REST/MCP 用户保存（已带 `expected_revision`/`expected_sha256`/`baseRevision`） | **CAS**（`expected_revision` 按 D7 保留全局计数、域事务入口锁内比较；`expected_sha256`/`baseRevision` 按文件/笔记令牌） | 保持现有 409 语义与测试契约 |
| HTML 编辑、笔记保存 | **CAS**（已有门：HtmlObservationGate/笔记 revision，统一到短锁内重算即可，`lenientNoRecord` fail-open 分支须单独拍板是否保留） | 现成先例 |
| 系统类字段写（mastery 计数、quiz 聚合、状态派生） | 盲 patch，但冲突计数可观测（F13） | 高频小写不应被 label 编辑卡住 |
| 结构参数显式传入的服务调用（`moveNode(X,P)`） | 锁内复检目标存在/非 link/无环/真实旧父（D1），**不**再要求 turn 令牌之外的结构令牌——若调用来自 Agent 且参数源于旧观察，按第一行 CAS | 避免双重校验叠加假冲突 |

§4.3 原文"把操作自身前置与 turn 令牌一起放入 validate"应改为上表口径：**同一操作至多一种模式**。

#### D3 journal 提交点与恢复（解决 F5；泛化 `node-delete-operation.ts` 先例）

1. **步骤幂等化**：每种多文件操作定义一组 `ensure-*` 幂等步骤（`ensureNodeTrashed` 式），顺序无关、重放任意次收敛到同一终态；journal 只记操作类型+目标参数+期望终态，不记"下一步指针"。
2. **内容 payload 入 journal**：create/clone 新建文件的内容（或其 staging 路径+哈希）在 `prepared` 阶段落盘；无 payload 的日志只能回滚不能重放，create 类必须可重放。
3. **提交点**：`prepared`（意图+payload 落盘）→ 执行 `ensure-*` 步骤 → 全部完成翻 `done`。崩溃在不同阶段：`prepared` 未做完任何步骤 = 按步骤补齐或按参数回滚（逐操作表定，默认补齐）。不再单设 `committed` 阶段（两阶段足够，少一个状态少一类恢复分支）。
4. **进程内失败**：任一步骤抛错 → 在**当前锁内**立即用同一 `ensure-*` 集合收敛到终态（补齐优先于回滚），失败才向外抛并保留 journal。
5. **恢复排他与时机（F34 收紧）**：恢复**只在进程启动、listen 之前同步完成**，按图持 `gate` 排他，完成后才对外服务；禁止请求路径惰性恢复、禁止 `app.ready().then` 式异步启动恢复（现先例 `server-main.ts:154-174` 与在途请求并发，形态作废）。运行期不做周期恢复（进程内失败已就地收敛，D3-4）。恢复只处理 `prepared` 残留；身份哈希对不上（对象已被同 id 新节点替换等）→ 停手报人工核对，沿用先例的"需人工核对"Error 语义（`node-delete-operation.ts:110-133`），禁止猜测覆盖。
6. clone staging：快照写 `nodes/.staging-<txn>/`（`.` 前缀天然避开 `NODE_ID_RE` 扫描），发布段 rename 入位；残留 staging 由 normalizer 清。

#### D4 patch 的盘面表示（解决 F6/F12）

- 写事务的读一律 **raw `JSON.parse` 原始文件**（node.json 与 mastery.json 分开），patch 后按字段域拆分回写；禁止用 `readNode` 的 schema 合并对象作 patch 输入（防未知字段剥离与派生值回写，见 F12）。
- mastery.json：文件不存在= `{}`；**存在但不可解析 → 写事务拒绝**（读路径维持 fail-open 空 mastery，但这种节点禁止被写事务基于空值覆盖）。
- `parent` 落盘：根=字段缺失，非根=父 id 字符串；读侧归一化只发生在投影层（F2）。
- `_version`/`_migration_failed` **排除出全部域哈希、且 patch 写盘器原样保留不覆写**（F25 拍板；现行 `writeNodeInternal:446,469` 与 `writeMap:354-355` 的强制刷新必须在拆分后废除，否则 C01 必假冲突）。迁移动作本身走 gate 维护流程，不借普通写夹带版本号变更。

#### D5 同级 label 唯一的作用域（解决 F9）

**已拍板（2026-12-21）：扩展到改名路径，为硬约束。** 适用面三路径统一：① 建笔记在父文件锁内复核兄弟集（D1 集内复核）；② `renameNodeLabel` 与 Agent `update_node` 改名均须锁父文件（只串行不校验 content 域）并在锁内对最新兄弟集查重，冲突回 409/`DUPLICATE_LABEL`（工具层转 ToolResult 错误）；③ 通用 `addNode`（非笔记、非改名）仍不在此约束内（声明在案——若将来要求全域唯一再扩）。查重口径沿现行 `normalizeLabel`（`note-service.ts:2546-2548`：NFKC 归一 + trim + locale 小写），三路径共用同一函数禁止各写一份。注：根级节点改名时父为 root，对应"兄弟集"=`map.json.children`（锁 `map.json` 文件同理）。

#### D6 读者一致性分级（解决 F11）

- **页面读（readFullMap/节点读）**：接受事务中途瞬态（双亲/缺失），靠 `visited` 去重与跳过不可读保证不崩；不变量只在事务边界成立（§3 原口径，显式声明为"读者无一致性承诺"）。
- **`mapRevisions` bump 纪律（补，源于 F11 与现注释 `map-service.ts:170-176`"轮询不见半成品树"意图）**：每域事务在**全部写盘完成后恰 bump 一次**（事务中途不 bump）；REST 全图轮询读到 revision 后若读中途 revision 再变，允许重试一次双读（读到的快照以"开始读时的 revision"为界声明）。Agent turn 从撕裂快照记下的跨文件令牌组合是虚构的——单文件令牌各自真实、组合语义靠 D2 的 CAS 类锁内复检兜底，不把问题留给模型。
- **页面绑定派生面（F28）**：`findPrimaryHtmlFile` 类派生读的结果同样无一致性承诺，但**写**路径（addHtmlFile 等）必须在锁内对最新文件集复跑现行 `BindingChangeError` 检查（`map-service.ts:761-769`），禁止以旧文件集快照放行。
- **物化读（导出 ZIP、clone 快照、跨图转移）**：必须一致。实现：D1 式快照+锁内复核（clone 已按此设计，`§5.2`，F30 补 pageHash/笔记 revision；导出补同等要求：锁外打包、逐文件哈希复核源未变，变化则重打包或报冲突。现状 `cross-func-d6` 的"可读半成品"行为就此收紧）。

#### D7 `expected_revision` 保留全局计数（已拍板 2026-12-21；推翻审计的按资源映射建议）

**拍板：保留全局计数语义不变。** `expected_revision` 仍是 `mapRevisions` 的整数计数（`routes/map.ts:20-44` checkRevision），字段名、数值语义、409 响应形状（`revision_conflict`+`revision` 基线）全部沿现行契约，cc4/`map-link`/`map-rename-routes` 的 stale→409 测试预期不变。审计指出的代价（无关域变更也使旧令牌失效、假冲突）已知悉并接受——换来的是契约零迁移与心智简单。

连带规则（保留语义下必须定死，否则全局计数在新模型下会失真）：
1. **单一 bump 点**：计数只在域事务全部写盘完成时恰 +1（D6 bump 纪律升格为唯一规则）；现行散落的 `bumpRevision` 调用点（turn 末/REST 写/share 导入等，`map-service.ts:170-208`）全部收敛到域事务提交尾，禁止任何路径绕过域事务直接 bump。
2. **比较点收敛**：`expected_revision` 的正确性比较放在域事务入口（gate 共享锁内、任何写盘前）做——数值与当前计数不符即 409 且不写盘。路由层现行"锁外先比"可保留为快速失败，但**以锁内比较为准**（锁外比完被并发 bump 钻空子的窗口由锁内复比关闭）。
3. **定位声明**：全局计数是**兼容层乐观门**而非正确性门——树正确性仍由物理锁+D1 复核保证（D2）；前端/MCP 收到全局 409 后按现行流程刷新 revision 重试即可，不必引入域令牌协商。未来若假冲突率不可接受，再按资源映射演进（接口字段可同名演化数值为摘要字符串，需届时发版声明）。

#### D8 事务上下文、嵌套与 gate（解决 F10）

- `withDomainTransaction` 用 ALS 存**事务对象**（已持锁集+txId），重入=加入当前事务；内层不得新取锁；**需要新锁集的服务调用必须在使用方就声明全集**（工具层一次声明，`§11.2` 的 multi-call 合并即为此），禁止"事务内动态加锁"。**键集扩张规则（审计补充，针对现状普遍的"外层锁→内层服务方法再取锁"形态，如 `wrongbook-aggregation.ts:43→152`、`node-delete-operation.ts:107→145/197`、`share-service.ts:1620→1706`、`createNote→addNoteNode`）**：服务方法双形态——无活动事务时自开事务；有活动事务时加入并校验所需 key ⊆ 已持锁集，⊆ 不成立则**快速失败**（抛明确错误要求调用方扩声明），禁止追加取锁（破坏全序）也禁止静默无锁执行。迁移期用此失败信号逐个暴露未扩声明的复合调用点（F20 清单即首批）。
- gate 共享→排他**禁止升级**：事务内触发维护操作（rename-id/导入/git 回退）必须结束当前事务后以排他 gate 重新发起；§4.1 原"或仅维护时设置标记"的二选一就此拍板为"普通事务恒取 gate 共享（入同一字典序集合）、维护操作取排他"，不留实现二义。
- 后台任务（`startBatchJob`、handoff、wake）一律在**无 ALS 上下文**中启动（`als.exit` 或显式新建上下文），其观察集为空、从自身读起（修正 §5.3"不继承"的表述为可执行机制）。
- gate、file、identity、catalog 全入 §4.1 同一字典序集合；RW gate 防饿死（队列中出现排他等待者后，共享请求不再插队）。

#### D9 删除的 relations 语义（解决 §12.2-F8；注意与原文 F8=存量 parent 缺失问题无关）

**已拍板（2026-12-21）：选 A——删除必清，统一两条路径。** REST `deleteNode` 补上 relations 清理（现状只有 Agent journal 路径清，§12.2-F8）；语义细则：① 清理对象集经 D1 发现协议在锁内复核（全图扫描持有者，集外新持有者整集重跑）；② 每持有者清理为内容域 patch 且校验其 `C`（与本条拍板 6 不冲突——被删节点自身不校验 `C(X)`，但**持有者**的 `C` 必须校验，否则会覆盖持有者并发内容写）；③ 清理失败（持有者已删/哈希不符）按 `node-delete-operation` 先例停手报人工核对，不静默跳过。I8 的"删除时清理 relation"自此为强制行为。连带拍板 6（删除不校验被删节点内容哈希，见 §5.2 删除行与 §9）一并生效。

#### D10 等待上限统一（解决现状三套等待策略）

域事务锁等待按操作类给上限并统一错误面：交互类（REST/笔记/单工具写）10s → `MAP_BUSY` 423 兼容现有前端文案（`NoteCreateDialog`）；Agent 工具类沿用 turn 剩余预算；维护 gate 排他等待单独长上限（导入/git 回退可达分钟级）并上报 holder。禁止新增无限等。**git 锁序**：保留现行全局序"数据锁 → git commit 锁"（`git-state-service.ts:816-820`），但 git commit 的实际执行一律移出数据锁：锁内只做数据写+journal 修尾，commit 在释放后按 journal/待提交清单异步补做（覆盖 `note-history.ts:379-415` 的"整图锁内 commitDue"现行反例形态）；任何路径禁止持 git 锁再等数据锁（反序）。

#### D11 双轨迁移互斥（解决 F14）

迁移期任何域事务同时短持旧 per-map `WriteLock`（毫秒级，代替整轮持有）；未迁移的整轮锁持有者（chat turn）与域事务因此互斥不裸奔。顺序硬约束：**先把全部直写入口收口进域事务（`map-tools.ts:627,631,703,893,1254,1267` 的直接 `writeNode` 等须逐个收口），再撤 chat 整轮锁，最后摘域事务内的过渡旧锁。** §11 步骤 4 的"移除旧锁"必须拆成这三个子步并标注各自的前置条件。

**单写进程约束（F22）**：内存锁只在单 backend 进程内有效。补可执行约束二选一——启动时单实例锁文件（第二实例同 `DATA_DIR` 启动即 fail-fast，desktop fork 拉起新子进程前确认旧进程已死）或明示 unsupported 并在启动日志/健康检查中告警。CLI 直写脚本（`archive-orphan-pages.ts` 等）须改为"检测到 backend 在跑则拒绝执行"，禁止与运行中 backend 共存写同一目录。

#### D12 session 并发（撤整轮锁的连带替代物，补 F18）

整轮锁顺带提供了"同 session 至多一轮在跑"的互斥（wake/handoff 的 idle 检查靠它填 TOCTOU 洞）。撤锁后须以**短临界区**替代，不恢复整轮锁：

1. **会话租约**：`session:<sessionId>` 一把 keyed 锁（会话文件 key）。turn 开始 = 短事务内复核 idle + 置 `running`（含 turnId）并释放；turn 结束置回 idle。wake/handoff 的"检查 idle 并接管一轮"必须是**同一次短事务内的检查+置位**，接管失败走现行退化回推路径，中间不留无锁窗口。
2. **会话文件 RMW**：`chat-service.ts` 对会话文件的读改写（现直写）进 `file:session` 短锁+tmp/rename（或至少串行化同 session 写），与地图域事务互不嵌套（先会话锁后释放、再地图写；禁止会话锁内跑 LLM 流）。
3. **handoff 确认哈希**（`main-agent-executor.ts:57-58` 的 `JSON.stringify(node)` sha256）：映射为 §2 的域哈希（确认对象为节点则 `C(X)`、为结构则 `S(X)/RS`），在接管短事务内复核，不另立一套。
4. 同 session 双窗口（用户连开两个聊天窗）语义：维持现行为（后到者排队/忙提示由 route 层按租约状态决定），不在数据层发明新语义。

### 12.4 复杂度分期建议（让算法保持简单）

| 期 | 做什么 | 不做什么 |
|---|---|---|
| **Phase 0**（纯修存量，可独立上线） | `parent` 恒写（F1，含 clone/restore/moveToTrash/rename 的真实父判定改 children 索引）、写盘原子化补齐（`writeMap`、mastery）、normalizer 一次性修复存量 `parent`、restore 造孤儿修复（F7） | 不引入哈希/新锁 |
| **Phase 1**（并发骨架） | keyed 短锁 + D1 发现协议 + D3 journal（泛化删除先例）+ D11 双轨收口 + 撤整轮锁；内部写一律锁内复检+patch（D2 盲 patch 类） | 域哈希只在现存 CAS 点（HTML/笔记）内部用，不新建 TurnObservationStore |
| **Phase 2**（语义层） | 域哈希令牌 + TurnObservationStore（D2 的 CAS 类，含子代理强制观察 F21）+ `expected_revision` 全局计数比较点收敛（D7）+ 改名查重（D5 已拍板）+ 删除必清 relations（D9 已拍板）+ 导出一致快照（D6） | 内存结构索引、`S` 大锁、哈希缓存全部后置；`expected_revision` 按资源映射不做（D7 已否决） |

判据：结构操作频率低、地图规模小，Phase 1 已消除截图问题（笔记不再等整轮）与一切"物理锁+锁内复检"可判定的树损坏 race；Phase 2 买到的是"模型按过期读数决策"时的显式冲突（语义层防呆，非结构正确性必需，D2 的 CAS 类）——分开上线、各自可回滚。

### 12.5 §10 测试矩阵补充（D 系列）

- F1：存量无 `parent` 节点的 move/delete/restore/rename 回归 + normalizer 后全图 `parent` 与 children 索引一致断言。
- D1：构造"发现后被插入新引用者/新子树成员/祖先链变更"的三类幻读交错，断言作废重跑收敛且终态满足 I1–I8。
- D2：同上双模式各一例——CAS 类旧观察写必冲突、盲 patch 类与异域并发必双成功。
- D3：每种多文件操作在每个 `ensure-*` 步骤间注入崩溃，重启 gate 恢复后不变式绿 + 幂等重放；clone staging 残留清理。
- D4：mastery 损坏文件时写事务拒绝且文件字节不变；含未知字段 node.json patch 后字段不丢。
- D5/D7：改名 vs 建笔记同名竞争（已拍板硬约束，两路径同归一函数）；`expected_revision` 全局语义（无关域变更后旧值 → 锁内比较 409、刷新后重试成功；cc4 原断言不变）。
- F21：子代理编辑未读过的页面 → fail-closed 拒绝并提示先读；子代理先读后被父/他方改页 → CAS 冲突、重读后成功；head-only 变更触发整文件 `pageHash` 冲突（定死口径的显式断言）。
- D6：导出与 move 交错 → 导出内容一致（新语义后 `cross-func-d6` 预期需更新）。
- D8：后台批次从持锁上下文启动的写必重新竞争（沿现状分析 §6.2 的验证法落用例）；嵌套域事务不自死锁。
- D11：双轨期新路径（域事务）与未迁移路径（旧整轮锁直写）并发写同一节点，断言不丢更新——迁移完成前此用例常驻。
- F24：三操作成环反例（T1 move(X→Y) 等锁、T2 移 Y 延伸链、T3 移新祖先至 X 后代）确定性交错，断言 D1 重跑后拒绝成环且不写盘。
- F25/F26：结构写后并发内容观察不假冲突（`_version` 不覆写断言）；move 与 update_mastery 并发双成功（拆分写盘器前置的回归门）。
- F29/F30/F31：批量删确认集变化整单冲突；clone 源页字节中途变更→冲突无撕裂副本；create 幂等键同参重试返回原结果不建重复节点。
- F32/F33：F8 存量链的环检改合并索引后漏检反例转绿；`node_type`/`link_target` 交叉非法组合 patch 被锁内全量复核拒绝。
- D12：wake 接管与用户发消息同时到达同 session，断言仅一轮置位成功、另一路走退化回推，会话文件无丢写。
- F37：initUser 并发双启动只建一份图；guidance 生成期间节点被改、回写按 CAS 语义丢弃或冲突（按拍板口径断言）。

