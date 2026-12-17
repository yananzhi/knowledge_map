# M4 归档：多根 + rank + 用户目录 + 跨用户隔离 + source 标记（2026-09-15）

> 权威输入：`docs/全面skill化/4. 基础设施详细设计/M4-用户目录rank详细设计.md`（下称"设计"）+ plan §0（金丝雀）§6（M4 原文）。
> 前置：M3 文件源 loader 已合入（`7cc9b80`）；开工前工作树干净。

---

## 1. 结论

M4 按设计落地：多根注册（项目低 rank → 用户高 rank，同名用户赢）、用户目录 `data/{userId}/skills/` fail-open、
跨用户隔离零新机制（复用 per-turn registry 实例边界）、`source` 顶层标记（渲染零影响）。**接线注入点唯一**
（`agent-flow.ts` run1 新建 registry 处）。

## 2. 交付清单

| 文件 | 改动 |
|---|---|
| `packages/backend/src/agents/skills/types.ts` | +9：`SkillSource` 类型 + `SkillDefinition.source?` 顶层可选字段 |
| `packages/backend/src/agents/skills/loader.ts` | +7/-2：`copyDef` 透传 `source`（缺省不写键，旧 TS 常量形状不变）——**本文件唯一改动** |
| `packages/backend/src/agents/skills/file-source.ts` | +283/-75：`registerFromDirectories`（rank 裁决/覆盖/内置保护/槽位重放）+ `sourceOf` + rank 常量 + 扫描器抽为内部 helper；`registerFromDirectory` 退为薄包装 |
| `packages/backend/src/agents/agent-flow.ts` | +41：`resolveProjectSkillsDir` helper + run1 registry 新建点接线（项目根 200 / 用户根 100，try 包裹降级） |
| `packages/backend/src/agents/skills/file-source-multiroot.test.ts`（新增） | TC-M4-1 … TC-M4-5（12 用例） |
| `packages/backend/src/agents/skills/file-source.test.ts` | 2 条断言随 M4 §9 语义更新 + 1 条新增（内置保护） |

## 3. 金丝雀三重

### 3.1 结构

```
$ git status --porcelain
 M packages/backend/src/agents/agent-flow.ts
 M packages/backend/src/agents/skills/file-source.test.ts
 M packages/backend/src/agents/skills/file-source.ts
 M packages/backend/src/agents/skills/loader.ts
 M packages/backend/src/agents/skills/types.ts
?? packages/backend/src/agents/skills/file-source-multiroot.test.ts
$ grep -n source packages/backend/src/agents/skills/loader.ts
34: // M4：source 是顶层 provenance，缺省不写键（保持旧 TS 常量形状不变）
35: ...(def.source === undefined ? {} : { source: def.source }),
```

- `loader.ts` 的 source 命中仅 `copyDef`（设计 §7-1 要求）：不参与三字段比对、不进 `buildManifestSection`。
- `tools/index.ts`、三 `definition.ts`、`chat-service.ts`、`test-cases/**` 零改动。
- `agent-flow.ts` 的 +41 行是"接线 + 路径 helper + 注释"；设计 §3 的"接线注入一处"达成（另一处 `tools/index.ts` 已按设计否决）。

### 3.2 单测

| 命令 | 结果 |
|---|---|
| 五文件聚焦跑（89 用例） | pass 89 / fail 0 |
| 全量编译 shared + backend + frontend（Node v20.19.1） | 三包 exit 0 |
| `node scripts/test.mjs pre-commit`（全量 mock） | **PASS**（TOTAL 533.0s；shared 220 / backend:mock **2727/2727** / frontend / electron / audit 全 PASS） |
| `node scripts/test.mjs smoke` | **PASS**（TOTAL 156.2s，5 项全 PASS） |

### 3.3 字节零漂移（金丝雀）

- **单测形态**（TC-M4-4 前半）：用户根缺席时，多根调用的 `registered` 与 `buildManifestSection()` 与纯项目调用**逐字节相等**。
- **生产形态**：dev 项目根 `packages/backend/skills/` 里的三份 fixture 与内置 TS 常量逐字节相同（M3 TC4 已锁），
  走"文件与内置同值 → 幂等跳过"⇒ registry 内容与 M3/M2 完全一致 ⇒ run1 system/manifest 字节不变。
  实测：跑 agent-flow/skill-batch-flow 子集，日志中**没有任何** `protected builtin` warn，只有 4 条
  `root missing or unreadable: .../u1/skills`（用户根缺席的常态 fail-open）。
- **打包态**：`resolveProjectSkillsDir()` 候选都不存在 → 返回首选路径，读取侧 warn + 空集，与"无文件源"等价。

## 4. 设计未覆盖 / 设计内部张力处的解释决定（评审重点）

1. **"同 rank 异义抛错"的读法**：设计 §2.1 给了含 `rootOrder`/`localOrder` 的 tie-break 比较器，§2.2 表格却要求
   "同 rank 异义 → 抛错"。两者在"两个根 rank 相同但 root 序不同"时冲突（比较器会挑先到者而非抛错）。
   实现取**安全优先**：rank 不同 → 数值小者赢（低者记 `superseded`，内容不一致才额外 skipped+warn）；
   **rank 相同 → 同值幂等（先到者保留）、异义抛错**（rank 无法裁决 = 作者错误，必须大声，绝不静默挑一个）。
   root 序/路径序只用于"先到者"与槽位序的确定性，不用于打破同 rank 的内容冲突。
2. **隐式 rank = 数组序（递增）**：`root.rank ?? rootOrder` ⇒ 无 rank 时"先到者数值小 ⇒ 平手时先到者赢"，
   与设计 §2.1 字面一致。生产接线**显式传** `PROJECT_FILE_RANK(200)` / `USER_FILE_RANK(100)`，用户赢；
   测试用"反序无 rank"调用证明"赢家与显式 rank 调用一致"（行序仍按数组序，故只断言赢家层面等价）。
3. **文件与内置"同值"不报警**：设计 §9 规定"文件 vs 内置 → 只跳过"，未区分同值/异值。实现区分：
   **同值 → 幂等跳过（不 skipped、不 warn）**；异值 → `protected builtin skill "<name>"` + warn。
   理由：M3 的三份 fixture 正好落在项目根，且与内置逐字节相同；若按字面一律 warn，dev 下**每 turn 刷 3 条**
   无诊断价值的常态告警。安全性不受影响（同值不构成覆盖企图），TC-M4-5 仍锁死"异文案必被保护性跳过"。
4. **M3 两条断言的语义变更（有意取代，非回归）**：
   - "目录缺席：warn + 空 skipped" → 现为 `skipped = [{file: <root>, reason: "root missing or unreadable: <dir>"}]`（设计 §2.2 新增 reason）。
   - "文件与内置异义 → 抛错" → 现为**保护性跳过**（设计 §9 明确取代 M3 §2.4 的"唯一抛错"）。
   抛错路径收窄为：**文件之间同 rank 异义** 与 **在席非内置定义的异义**（M3 测试已改用后者覆盖抛错路径）。
5. **`registered` 语义**：取 `registry.list()` 的名序（设计 §2.1"赢家名表，与 list() 名序一致"），
   因此**包含调用方预注册的内置三 Skill**，而不只是本次文件扫描新增的名字。TC-M4-1 显式 `deepEqual(result.registered, registry.list() 名序)`。
6. **槽位重放（原位替换）**：槽位序 = 候选首次出现序（根序 × 根内路径序）⇒ 内置三 Skill 相对序固定、
   项目新名 append 在内置后、用户新名 append 在项目后、同名被用户覆盖时**槽位不动**（registry 无 update 接口的替代实现）。
7. **接线只在"本 run 新建 registry"路径**（`!input.skillTurnShared`）：runN 递归复用 `skillShared` ⇒ 同一 turn 内不重读文件，
   正好是 M5"改文件下 turn 生效、turn 内不追溯"的快照语义落点。
8. **路径解析**（设计未指定）：`resolveProjectSkillsDir()` 候选取 `../../skills`（dev/tsc）与 `./skills`（打包态同目录），
   与 `guard-config.resolveConfigPath` 同构；都不存在时返回首选（读取侧 fail-open）。
9. **已知噪音（留给 M5）**：用户根缺席时每 turn 一条 `root missing or unreadable` warn。M5 §3 已有
   "同 root warn 只一次"的降级设计，M5 落地时把这条注册期 warn 一并纳入去重；M4 不做（不改设计给定语义）。

## 5. 明确未做（非目标）

- 不做 UI 开关、不做审核治理（Q5）、不改提示词一字、不增删工具（用户 Skill 不得自带工具加载）、不动传输层。
- `source` 不进 manifest 行/不进三字段比对（结构保证：`buildManifestSection` 只读 `manifest.*`）。
- 未把新测试加进 `scripts/smoke.manifest.json`（默认落 Smoke Slow，`pre-commit` 覆盖）。

## 6. 命令与结果（逐条实测）

| 命令 | 结果 |
|---|---|
| 五文件聚焦跑（89 用例） | pass 89 / fail 0 |
| 全量编译（shared + backend + frontend） | 三包 exit 0 |
| `node scripts/test.mjs pre-commit` | PASS（533.0s；backend:mock 2727/2727） |
| `node scripts/test.mjs smoke` | PASS（156.2s） |

## 7. 回滚（< 15 分钟）

1. revert `agent-flow.ts` 接线块 + `resolveProjectSkillsDir` + 两处 import。
2. 删 `registerFromDirectories`/`sourceOf`/rank 常量与 `file-source-multiroot.test.ts`（保留 M3 单根路径）。
3. revert `types.ts` 的 `source?` 字段与 `loader.ts` 的 `copyDef` 一行；revert `file-source.test.ts` 两条断言。
4. `node scripts/test.mjs smoke` 全绿即完成。用户目录残留无害（不被读；M5 前无监听）。

## 8. 交 M5 的入口点

- 接线点行号：`agent-flow.ts` 的 `if (!input.skillTurnShared) { ... registerFromDirectories([...]) }` —— M5 只在这里前后加观测（poll 快照 + `skills-reloaded` 日志），**不改这一行的参数/顺序/错误处理**。
- 项目根：`resolveProjectSkillsDir()`；用户根：`path.join(dataDir, userId, "skills")`（M5 的 watcher 懒单例按这两个根建）。
- 注册期"root missing"warn 的去重（§4-9）建议随 M5 的 `closeAllSkillWatchers`/降级 warn 一起做。
