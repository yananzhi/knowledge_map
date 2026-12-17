# S4 详细设计：`scripts/smoke.manifest.json` Skill UI 测试路径失效修复

> 状态：详细设计（只写文档，不改任何代码 / JSON）。
> 归属：M10（用户 Skill 管理）迁移收尾；上游问题由 `docs/全面skill化/5. 基础设施plan_2/M10-用户Skill管理详细设计.md` 顶部状态横幅第 5 条标注。
> 参考写法颗粒度：`plan/tmp/2026-09-19-m13-leftover-todos.md`。
> 约束：纯 ESM；纯中文；无 emoji；不扩范围（只修路径，不重构 manifest 机制）。
> 关键文件：`scripts/smoke.manifest.json`、`scripts/test.mjs`、`packages/backend/scripts/run-tests.ts`、`packages/frontend/vitest.config.ts`。

---

## 0. 结论先行（TL;DR）

- **失效路径共 2 条，全部在 manifest 的 `frontend` 段**（`scripts/smoke.manifest.json:210-211`）；`backend` 段 196 条全部有效。
- 根因：commit `8644629`（2026-09-18）把 Skill 管理 UI 从 `SettingsPanel/` 迁到独立的 `SkillsPanel/`，删旧测试、建新测试，但**没有同步 `scripts/smoke.manifest.json`**。
- 后果：`frontend:manifest`（smoke 快圈）里这 2 个文件路径作为 vitest filter 传进去后**匹配不到任何文件，被静默忽略**；实测 `npx vitest list <旧路径>` 输出为空、退出码 0，无任何告警。这 21 条 Skill UI 用例因此落入 `frontend:slow`（慢圈），快圈漏跑。
- 修复：把 `scripts/smoke.manifest.json:210-211` 两行的目录名 `SettingsPanel/` 改为 `SkillsPanel/`。纯路径修正，不改机制。
- 可观察证据：同一批 `vitest list`，修复前 manifest 前端合计 348 条、修复后 369 条，**增量恰为 21**（= `SkillsSection.test.tsx` 9 条 + `skills-helpers.test.ts` 12 条）。
- 额外发现：后端 `packages/backend/scripts/run-tests.ts:147-169` 已有 `validateManifest()`，后端路径缺失会**抛错**；前端消费方 `scripts/test.mjs` **没有任何等价校验**。这个前后端不对称正是本次盲区的成因。建议可选补一个前端路径存在性校验（见 §3.2），但标为可选、不扩大本次提交。

---

## 1. 背景与现象

### 1.1 现象

`scripts/smoke.manifest.json` 的 `frontend` 段第 210-211 行仍写：

```json
    "src/components/SettingsPanel/skills-helpers.test.ts",
    "src/components/SettingsPanel/SkillsSection.test.tsx",
```

而 M10 迁移后，这两个文件实际位于：

```
packages/frontend/src/components/SkillsPanel/skills-helpers.test.ts
packages/frontend/src/components/SkillsPanel/SkillsSection.test.tsx
```

`SettingsPanel/` 下已不存在名为 `skills-helpers.test.ts` / `SkillsSection.test.tsx` 的文件（该目录仅保留 `settings-helpers.test.ts`、`AboutSection.test.tsx`、`SettingsPanel*.test.tsx`）。

### 1.2 根因（已用 git 历史核实）

时间线：

| 时间 | commit | 事件 |
|---|---|---|
| 2026-08-26 | — | `smoke.manifest.json` 的 `generatedAt`，此时 Skill UI 测试仍在 `SettingsPanel/` |
| 2026-09-18 | `8644629` | `feat(skill): Skill 管理独立成左侧栏面板 + Skill ID/展示名分离`。**同一次提交里**删除 `packages/frontend/src/components/SettingsPanel/skills-helpers.test.ts` 与 `.../SkillsSection.test.tsx`，并新建 `packages/frontend/src/components/SkillsPanel/` 下的同名测试。**未触碰 `scripts/smoke.manifest.json`**。 |
| 2026-09-19 | `9328027` | 之后唯一一次改 manifest 的提交，只加了 2 行无关的 backend 用例路径，未发现前端已失效。 |

`git log --diff-filter=D` 确认旧路径在这两个文件上只有一次删除记录（即 `8644629`），新增记录在 `SkillsPanel/`。因此根因是：**文件迁移后 manifest 未同步**，且前端消费方对失效路径不报错，掩盖了问题。

补充事实：

- 仓库内**没有** manifest 生成器脚本（全仓 grep `smoke.manifest` / `thresholdMs` / `generatedAt`，除 manifest 自身与消费方 `test.mjs` / `run-tests.ts` 外无其它引用；`generatedAt`、`thresholdMs` 只是元数据，无人读取）。所以 manifest 是**手工维护**的，修复方式是直接改 JSON，不存在「重新生成」路径。

### 1.3 影响面

- 受影响用例共 **21 条**：
  - `SkillsSection.test.tsx`：9 条（TC-UI-M10-1/2/4/5/7/9/11/17，以及「内置 Skill 不进列表」「编辑器弹框不得留在带 transform 子树」）。
  - `skills-helpers.test.ts`：12 条（`apiListSkills`/`apiCreateSkill`/`apiWriteSkill`/`apiDeleteSkill` 的 URL 与错误分流，以及 `validateDraft`、ID/展示名分离、CRLF 归一等纯函数用例）。
- 影响**仅限 smoke 快圈的 `frontend:manifest` 套件**。这 2 个文件仍会被以下套件跑到：
  - `frontend:slow`（`complement(discoverFrontendFiles(), manifest.frontend)`，因为 manifest 里是旧路径，真实新文件落在补集里，见 `test.mjs:99-102, 373-376`）；
  - `frontend` / `pre-commit` / `release`（走 `discoverFrontendFiles()` 全量发现，见 `test.mjs:79-96, 366-367, 388-395, 304`）。
- 即：**提交前的 smoke 快圈（AGENTS.md 固定流程第 5 步）会漏跑这 21 条**，慢圈/全量仍覆盖。风险等级：中（并非完全丢失覆盖，但快圈是日常高频门禁，M10 之后的 Skill UI 回归在快圈里没有保护）。

---

## 2. 全量核验表

### 2.1 核验方法

按 manifest 各段语义确定基准目录，逐条 `fs.existsSync` 判断：

| 段 | 基准目录 | 消费方 | 是否校验失效路径 |
|---|---|---|---|
| `backend` | `packages/backend/` | `packages/backend/scripts/run-tests.ts` | **会**（`validateManifest` 抛错） |
| `frontend` | `packages/frontend/`（vitest root = 包根，路径形如 `src/...`） | `scripts/test.mjs` 的 `runFrontend` | **不会**（静默） |

vitest 配置佐证：`packages/frontend/vitest.config.ts` 未设置 `root`，默认 root = `packages/frontend/`；`test.environment: "jsdom"`，`exclude: ["e2e/**", "node_modules/**"]`。`scripts/test.mjs` 传给 vitest 的 filter 即 `path.relative(PACKAGES.frontend, ...)` 得到的前向斜杠相对路径（`test.mjs:79-96`），与 manifest 条目格式一致。vitest 版本 `^3.0.0`（实测 3.2.4）。

核验脚本见附录 A（可直接重跑，结果可复现）。

### 2.2 前端全量核验表（33 条，逐条）

| # | manifest 路径（`frontend` 段） | 文件存在 | 处置建议 |
|---|---|---|---|
| 1 | `src/components/ChatPanel/batch-progress-reducer.test.ts` | 存在 | 保留 |
| 2 | `src/components/ChatPanel/batch-snapshot.test.ts` | 存在 | 保留 |
| 3 | `src/components/ChatPanel/SessionStatsBar.test.tsx` | 存在 | 保留 |
| 4 | `src/utils/cache-stats-format.test.ts` | 存在 | 保留 |
| 5 | `src/utils/time.test.ts` | 存在 | 保留 |
| 6 | `src/components/SettingsPanel/settings-helpers.test.ts` | 存在 | 保留（该文件确实还在 SettingsPanel） |
| 7 | `src/components/SettingsPanel/skills-helpers.test.ts` | **缺失** | **改指 `src/components/SkillsPanel/skills-helpers.test.ts`** |
| 8 | `src/components/SettingsPanel/SkillsSection.test.tsx` | **缺失** | **改指 `src/components/SkillsPanel/SkillsSection.test.tsx`** |
| 9 | `src/data/llm-presets.test.ts` | 存在 | 保留 |
| 10 | `src/services/api/learning-plan.test.ts` | 存在 | 保留 |
| 11 | `src/services/api/batch.test.ts` | 存在 | 保留 |
| 12 | `src/services/http-transport-stream-truncation.test.ts` | 存在 | 保留 |
| 13 | `src/services/http-transport-abort-cancel.test.ts` | 存在 | 保留 |
| 14 | `src/services/transport.cross-func-m2-stream-abort.test.ts` | 存在 | 保留 |
| 15 | `src/contexts/DeviceContext.test.tsx` | 存在 | 保留 |
| 16 | `src/components/ToolResultCard/ToolResultCard.test.tsx` | 存在 | 保留 |
| 17 | `src/components/KnowledgeMap/HtmlImportDialog.test.tsx` | 存在 | 保留 |
| 18 | `src/components/SettingsPanel/AboutSection.test.tsx` | 存在 | 保留 |
| 19 | `src/components/BatchProgressPanel/BatchProgressPanel.test.tsx` | 存在 | 保留 |
| 20 | `src/components/MobileHeader/MobileHeader.test.tsx` | 存在 | 保留 |
| 21 | `src/components/TabBar/TabBar.test.tsx` | 存在 | 保留 |
| 22 | `src/hooks/useMapSyncPoller.test.ts` | 存在 | 保留 |
| 23 | `src/components/ProfilePanel/ProfilePanel.test.tsx` | 存在 | 保留 |
| 24 | `src/components/ChatPanel/MessageContent.page-link.test.tsx` | 存在 | 保留 |
| 25 | `src/services/api.test.ts` | 存在 | 保留 |
| 26 | `src/services/transport.cross-func-m1-binary-parity.test.ts` | 存在 | 保留 |
| 27 | `src/hooks/useMapSyncPoller.cross-func-e3-refresh-no-interrupt.test.ts` | 存在 | 保留 |
| 28 | `src/hooks/useChatSyncPoller.test.ts` | 存在 | 保留 |
| 29 | `src/components/UpdateDialog/UpdateDialog.test.tsx` | 存在 | 保留 |
| 30 | `src/components/PageViewer/PageViewer.test.tsx` | 存在 | 保留 |
| 31 | `src/components/LeftSidebar/LeftSidebar.test.tsx` | 存在 | 保留 |
| 32 | `src/services/transport.test.ts` | 存在 | 保留 |
| 33 | `src/services/api/chat-activepage-review.test.ts` | 存在 | 保留 |

**小结：前端 33 条中 31 条存在、2 条缺失（即第 7、8 条）。**

### 2.3 后端全量核验表（196 条）

**结果：196/196 全部存在，无缺失项。** 逐条明细见附录 B（由附录 A 脚本输出，逐行标注 `OK`）。

按目录聚合：

| 分组 | 条数 | 存在 |
|---|---|---|
| `src/agents/**` | 88 | 88 |
| `src/routes/**` | 32 | 32 |
| `src/services/**` | 58 | 58 |
| `src/test-cases/**` | 16 | 16 |
| `src/build-bundle.test.ts` + `src/index.test.ts` | 2 | 2 |
| **合计** | **196** | **196** |

> 说明：后端失效路径会由 `run-tests.ts:147-169` 的 `validateManifest` 直接抛错，所以后端段本就不容易静默腐化——这也解释了为何只有前端段出问题。

### 2.4 `shared` / `electron` 段

manifest 中**没有** `shared` / `electron` 数组（顶层只有 `version`、`generatedAt`、`thresholdMs`、`backend`、`frontend`）。原因：

- `shared` 套件走 `npm test`（`test.mjs:150-152`），不读 manifest；
- `electron` 套件走 `scripts/run-tests-glob.mjs`（`test.mjs:171-173`），不读 manifest；
- 全仓 grep `smoke.manifest` 在 `packages/electron` 下无命中。

**故这两段无需核验，也不存在本次同类问题。**

### 2.5 可疑但非「失效」项（决策点，不在本次范围）

核验过程中发现以下文件「存在但不在 manifest 里」，即当前落在 `frontend:slow`：

| 路径 | 现状 | 建议 |
|---|---|---|
| `src/components/SkillsPanel/SkillsPanel.test.tsx` | 存在，未列入 manifest | **本次不加**（见 §7）。是否纳入快圈属独立覆盖决策，勿与本次路径修复混提。 |
| `src/components/SettingsPanel/SettingsPanel.{openai-store,model-list,guided-learning,batch-mode,add-repeat-save}.test.tsx`（5 个） | 存在，未列入 manifest | 历史如此，不属本次问题。 |

当前 `frontend` 全量发现 99 个测试文件、manifest 33 条、补集（`frontend:slow`）68 条（核验脚本实测）。本次修复只把第 7、8 条「从补集搬回 manifest」，不改动其它 66 条补集项。

---

## 3. 修复方案

### 3.1 精确改动（必需）

**唯一改动文件**：`scripts/smoke.manifest.json`。

```diff
@@ line 209-211 @@
     "src/components/SettingsPanel/settings-helpers.test.ts",
-    "src/components/SettingsPanel/skills-helpers.test.ts",
-    "src/components/SettingsPanel/SkillsSection.test.tsx",
+    "src/components/SkillsPanel/skills-helpers.test.ts",
+    "src/components/SkillsPanel/SkillsSection.test.tsx",
```

- 只改第 210、211 行两行的目录名 `SettingsPanel` 改为 `SkillsPanel`；文件名、扩展名、缩进（4 空格）、数组顺序、尾部逗号均不变。
- 第 209 行 `settings-helpers.test.ts` **保持不动**（该文件确在 `SettingsPanel/`）。
- `version` / `generatedAt` / `thresholdMs` 不改（无人读取，且不属于本次修复语义；避免制造无意义 diff）。
- 不建议用脚本整体重写 JSON（Windows 行尾陷阱见 AGENTS.md「Windows 行尾符陷阱」）；用 Edit 工具做 2 处局部替换，保留原 LF 行尾。

### 3.2 可选防御增强：`test.mjs` 前端 manifest 路径存在性校验（非必需，独立小增强）

**问题**：`scripts/test.mjs` 的 `runFrontend(files, label)`（`test.mjs:160-169`）把 manifest 条目原样当 vitest filter 传入。vitest 3.x 的 filter 语义是「对测试文件路径做匹配，匹配不到就忽略」，**不会因为单个 filter 无命中而报错**；只要还有别的 filter 命中，整次运行照常 PASS。实测：

```
$ npx vitest list src/components/SettingsPanel/skills-helpers.test.ts
（无输出）
EXIT_CODE=0
```

这就是「静默漏跑」的机制来源。

**与后端的不对称（本次的关键额外发现）**：后端消费方 `packages/backend/scripts/run-tests.ts:147-169` 已有 `validateManifest()`，任一 manifest 路径不在发现集内就 `throw new Error("Manifest contains N file(s) not found ...")`；`test.mjs` 侧完全没有等价逻辑。建议对齐。

**方案 A（推荐，最小 diff，镜像后端行为）**：在 `scripts/test.mjs` 增加一个前端校验函数，在 manifest 三个消费点调用。

设计（伪代码，供实现 session 参考）：

```js
/** 校验 frontend manifest 条目均在发现集内；缺失即抛错（对齐后端 validateManifest）。 */
function validateFrontendManifest(manifestFiles) {
  const discovered = new Set(discoverFrontendFiles());
  const normalized = manifestFiles.map(f => f.split(path.sep).join("/"));
  const missing = normalized.filter(f => !discovered.has(f));
  if (missing.length > 0) {
    throw new Error(
      `Frontend smoke manifest contains ${missing.length} file(s) not found in discovery:\n  ${missing.join("\n  ")}`,
    );
  }
  if (normalized.length < 10) {
    throw new Error(`Frontend smoke manifest has only ${normalized.length} files; minimum is 10`);
  }
  return normalized;
}

function loadFrontendManifest() {
  return validateFrontendManifest(loadManifest().frontend);
}
```

接入点：

- `runSmokeSuite()`（`test.mjs:252-261`）：`const frontendManifest = loadFrontendManifest();`，用它替换 `manifest.frontend`。
- `case "frontend:manifest"`（`test.mjs:368-372`）：同上。
- `case "frontend:slow"`（`test.mjs:373-376`）与 `runSmokeSlowSuite()`（`test.mjs:263-270`）：`complement(discoverFrontendFiles(), loadFrontendManifest())`，让补集计算也基于已校验清单（manifest 一旦失效就立刻抛错，而不是把迁移后的真实文件错算进慢圈）。

说明：`discoverFrontendFiles()` 已存在（`test.mjs:79-96`），返回与 manifest 相同格式的路径，可直接复用；阈值 10 为保守下限（当前 31），后端用的是 20，可自行取舍。

**方案 B（备选，独立脚本）**：新增 `scripts/check-smoke-manifest.mjs`，独立校验 backend + frontend 两段，作为 smoke 的一个步骤（类似 `audit`）。优点是可在 CI 单独调用、可独立测试；缺点是新增文件与机制，超出修复范围。**默认选 A**，B 仅在维护者希望把该守卫做成长期独立门槛时采用。

> 无论 A 还是 B，都属**可选防御**，应与本次 2 行路径修复**分开提交**，便于独立回滚。

### 3.3 本方案明确不改

- 不改 `thresholdMs` / `generatedAt` / manifest schema。
- 不改 `discoverFrontendFiles` / `complement` 的语义。
- 不改 vitest 配置。
- 不动 `backend` 段任何一条。

---

## 4. 测试与验证设计

### 4.1 修复前证据：确认失效路径「静默」

在 `packages/frontend/` 下：

```bash
# 只传旧路径：预期输出为空、退出码 0（静默漏跑的实证）
npx vitest list src/components/SettingsPanel/skills-helpers.test.ts; echo "EXIT=$?"
```

判定标准：**stdout 无任何测试行，`EXIT=0`**。这正是「静默」的证据（若 vitest 对无命中 filter 报错，则退出码非 0）。

对照：把 manifest 当前前端 33 条当作 filter 批量传给 `vitest list`，统计输出测试行数（修复前应为 **348**，与 M13 收口判据里 `frontend 348` 一致）。

### 4.2 修复后证据：确认新路径被选中

```bash
# 直接指定修复后的两条：预期列出 21 条测试、退出码 0
npx vitest list \
  src/components/SkillsPanel/skills-helpers.test.ts \
  src/components/SkillsPanel/SkillsSection.test.tsx; echo "EXIT=$?"
```

判定标准：**stdout 列出 21 行测试**（`SkillsSection.test.tsx` 9 条 + `skills-helpers.test.ts` 12 条），退出码 0。

再对修改后的 manifest 前端 33 条做批量 `vitest list`，统计测试行数，判定标准：**348 变 369，增量恰为 21**。这是「修复后被选中并纳入快圈」的定量证据。

### 4.3 端到端 smoke 验证（最终验收）

项目根执行：

```bash
node scripts/test.mjs smoke
```

判定标准：

- 总表 `TOTAL PASS`；
- `frontend:manifest` 一项的 vitest 汇总从修复前 `Tests 348 passed` 变为 `Tests 369 passed`；
- 其余套件（`shared` / `backend:manifest` 2175 / `electron` / `audit`）计数不变、不回归。

同时确认 `smoke` 未因新纳入的 21 条而超时或 flaky（`test.mjs` 无硬超时，但 AGENTS.md 参考值 smoke 约 3 分钟）。

可选补跑 `node scripts/test.mjs pre-commit` 确认全量前端不受影响（这 2 个文件本来就在全量里跑）。

### 4.4 可选防御（§3.2）的负向测试

若采纳方案 A，需验证「失效路径会抛错」：

1. 临时把 manifest 中任一条改成不存在路径（例如 `src/components/SkillsPanel/__nope__.test.ts`）。
2. 运行 `node scripts/test.mjs frontend:manifest`，预期：**非 0 退出**，输出出现 `Frontend smoke manifest contains 1 file(s) not found in discovery` 及该路径。
3. 还原该条，再跑一次，预期恢复正常（`TOTAL PASS`）。

### 4.5 Node v20.19.1 下的具体命令

本机实测：当前 shell 的 `node --version` 已是 `v20.19.1`，`vitest 3.2.4`。若 PATH 回落到 v22，按 AGENTS.md 绕开 `nvm use`，显式指向合规二进制。

Linux / macOS：

```bash
nvm use 20.19.1 && node --version   # 必须 v20.19.1
node scripts/test.mjs smoke
```

Windows PowerShell（本机形态，nvm-windows）：

```powershell
$n20 = "$env:LOCALAPPDATA\nvm\v20.19.1\node.exe"
& $n20 --version                      # 必须 v20.19.1
& $n20 scripts/test.mjs smoke
```

说明：本次修复只改 JSON 路径字符串，不涉及 `Blob`/`FileReader`/glob/`Uint8Array` 等版本敏感行为；但按 AGENTS.md 与团队约定，提交前的 smoke 一律在 v20.19.1 下跑。

---

## 5. 回滚

- **路径修复（必需）**：单文件单点回滚。
  - Git 层面：`git checkout -- scripts/smoke.manifest.json`（若该文件无其它未提交改动）。
  - 或手工把 210/211 行目录名改回 `SettingsPanel`。
  - 回滚后 smoke 会重新漏跑这 21 条（回到修复前状态），不影响其它套件。
- **可选防御增强**：若与路径修复分成两个提交，直接 revert 校验相关的那个 commit 即可，二者互不依赖。
- 无数据迁移、无 schema 变更、无版本号变更，回滚无副作用。

---

## 6. 风险

| 风险 | 等级 | 说明与缓解 |
|---|---|---|
| 新纳入的 21 条在快圈偶发失败 / 拖慢 smoke | 低 | 这些用例本就在 `pre-commit` / 全量 / 慢圈长期运行，稳定性已知；修复后先跑一次 `smoke` 观察计数与耗时。若出现版本敏感的 flaky（本目录大量 jsdom 加 `waitFor`），再单独评估，但不应因此把路径改回去。 |
| vitest filter 子串匹配导致误命中 | 极低 | manifest 条目是完整相对路径，`SettingsPanel` 改 `SkillsPanel` 不会与其它路径产生子串碰撞；批量 `vitest list` 的 348 变 369 计数可证无重复/误选。 |
| 手工改 JSON 引入格式错误（逗号/引号） | 低 | 只改 2 行的路径字符串；用 Edit 局部替换（保 LF）。改完可直接跑 smoke，或 `node -e "JSON.parse(require('fs').readFileSync('scripts/smoke.manifest.json','utf8'))"` 验证 JSON 合法。 |
| 误把可选防御一并合入，扩大回归面 | 低 | §3.2 明确标注可选、建议独立提交；本次必需改动仅 2 行。 |
| 后端段被误改 | 无 | 后端 196 条已全量核验有效，本方案不动后端。 |

---

## 7. 不做什么

- **不重构 manifest 机制**：不引入生成器、不改 schema、不把 `backend`/`frontend` 合并或拆分。
- **不新增/删除测试**，不改任何 `.test.ts`/`.test.tsx` 内容。
- **不把 `SkillsPanel.test.tsx` 加进 manifest**（见 §2.5）：它是「存在但未被选入快圈」，属覆盖策略决策，不是失效路径。若要纳入，应作为独立覆盖评估，不与本次混提。
- **不动 `SettingsPanel/settings-helpers.test.ts`** 等其它条目。
- **不改 `discoverFrontendFiles` / `complement` / vitest 配置 / CI 脚本**。
- **不顺手把 §3.2 的防御实现作为本次必需项**；它是可选增强，且应独立提交。
- 不改 `version`/`generatedAt`/`thresholdMs`。

---

## 附录 A：核验脚本（可复现）

将以下内容存为临时 `.mjs` 并用 Node 运行（本机实测 Node v20.19.1）。它逐条核对 manifest 两段并打印缺失项：

```js
import fs from "node:fs";
import path from "node:path";

const ROOT = "D:/work_dir/knowledge_map";
const manifest = JSON.parse(
  fs.readFileSync(path.join(ROOT, "scripts/smoke.manifest.json"), "utf-8"),
);
const BASES = {
  backend: path.join(ROOT, "packages/backend"),
  frontend: path.join(ROOT, "packages/frontend"),
};

for (const section of ["backend", "frontend"]) {
  const base = BASES[section];
  const missing = manifest[section].filter(rel => !fs.existsSync(path.join(base, rel)));
  console.log(`${section}: total=${manifest[section].length} missing=${missing.length}`);
  missing.forEach(m => console.log(`  MISSING: ${m}`));
}
```

实测输出（本次调研）：

```
backend: total=196 missing=0
frontend: total=33 missing=2
  MISSING: src/components/SettingsPanel/skills-helpers.test.ts
  MISSING: src/components/SettingsPanel/SkillsSection.test.tsx
```

补充：计算前端补集（即 `frontend:slow` 的实际范围）可用与 `test.mjs:79-96` 相同的遍历逻辑，本次实测 `discovered=99, manifest=33, slow=68`。

## 附录 B：后端 196 条逐条核验结果

基准目录 `packages/backend/`；`OK` = 文件存在。全部 OK，无缺失：

```
  1  OK  src/agents/active-page-review.test.ts
  2  OK  src/agents/agent-flow-batch-sse.test.ts
  3  OK  src/agents/b3b-isolation-review.test.ts
  4  OK  src/agents/c2-dual-skill-flow.test.ts
  5  OK  src/agents/recap-skill-flow.test.ts
  6  OK  src/agents/c5-bridge-flow.test.ts
  7  OK  src/agents/context.test.ts
  8  OK  src/agents/file-edit.test.ts
  9  OK  src/agents/generate-chat-guidance.test.ts
 10  OK  src/agents/guard-config.test.ts
 11  OK  src/agents/guard.test.ts
 12  OK  src/agents/guided-learning-hash.test.ts
 13  OK  src/agents/html-search.test.ts
 14  OK  src/agents/html-templates-quiz-state.test.ts
 15  OK  src/agents/html-utils.test.ts
 16  OK  src/agents/learning-planner.test.ts
 17  OK  src/agents/learning-to-batch.test.ts
 18  OK  src/agents/learning-tools.test.ts
 19  OK  src/agents/llm-text-utils.test.ts
 20  OK  src/agents/loop-breaker.test.ts
 21  OK  src/agents/mock-llm.test.ts
 22  OK  src/agents/orchestrator/b1-isolation-review.test.ts
 23  OK  src/agents/orchestrator/b2-isolation-review.test.ts
 24  OK  src/agents/orchestrator/background-batch.test.ts
 25  OK  src/agents/orchestrator/batch-job-tools.test.ts
 26  OK  src/agents/orchestrator/batch-terminal-followup.test.ts
 27  OK  src/agents/orchestrator/batch-wake-parent.test.ts
 28  OK  src/agents/orchestrator/bfix-isolation-review.test.ts
 29  OK  src/agents/orchestrator/cancel-finalize.test.ts
 30  OK  src/agents/orchestrator/orchestration-tools.test.ts
 31  OK  src/agents/orchestrator/orchestrator-concurrency.test.ts
 32  OK  src/agents/orchestrator/p0b-p1-degrade.test.ts
 33  OK  src/agents/orchestrator/planner-turn.test.ts
 34  OK  src/agents/orchestrator/resume-hook.test.ts
 35  OK  src/agents/orchestrator/resume.test.ts
 36  OK  src/agents/orchestrator/trace-override.test.ts
 37  OK  src/agents/orchestrator/trace-resume-review.test.ts
 38  OK  src/agents/orchestrator/v3-rerun.test.ts
 39  OK  src/agents/orchestrator/v4-cancel-gate.test.ts
 40  OK  src/agents/orchestrator/v5-prebuild-run.test.ts
 41  OK  src/agents/orchestrator/v6-failure-paths.test.ts
 42  OK  src/agents/orchestrator/p0b-step-ceiling.test.ts
 43  OK  src/agents/orchestrator/resume-kill-e2e.test.ts
 44  OK  src/agents/path-guard.test.ts
 45  OK  src/agents/prebuild-followup.test.ts
 46  OK  src/agents/profile-trigger.test.ts
 47  OK  src/agents/quiz-answer-compare.test.ts
 48  OK  src/agents/quiz-evaluate.test.ts
 49  OK  src/agents/quiz-extract.test.ts
 50  OK  src/agents/runtime/skill-loop.review.test.ts
 51  OK  src/agents/runtime/skill-loop.test.ts
 52  OK  src/agents/skill-batch-flow.test.ts
 53  OK  src/agents/skill-handoff-prune.test.ts
 54  OK  src/agents/skill-run-reminder.test.ts
 55  OK  src/agents/skills/activate-skill-tool.test.ts
 56  OK  src/agents/skills/assembly-table.test.ts
 57  OK  src/agents/skills/delegation.test.ts
 58  OK  src/agents/skills/learning/definition.test.ts
 59  OK  src/agents/skills/loader.test.ts
 60  OK  src/agents/skills/recap/definition.test.ts
 61  OK  src/agents/skills/skill-assembly-canary.test.ts
 62  OK  src/agents/skills/skill-assembly-fake-skill.test.ts
 63  OK  src/agents/skills/skill-assembly-write-guard.test.ts
 64  OK  src/agents/skills/skill-review.test.ts
 65  OK  src/agents/skills/tool-slots.test.ts
 66  OK  src/agents/sse-helpers.test.ts
 67  OK  src/agents/sub-agent/animation-gen-spec.test.ts
 68  OK  src/agents/sub-agent/dispatch-child-e2e.test.ts
 69  OK  src/agents/sub-agent/dispatch-child-tool.test.ts
 70  OK  src/agents/sub-agent/explore-spec.test.ts
 71  OK  src/agents/sub-agent/page-gen-spec.test.ts
 72  OK  src/agents/sub-agent/quiz-guard.test.ts
 73  OK  src/agents/sub-agent/registry.test.ts
 74  OK  src/agents/sub-agent/resume-cache-e2e.test.ts
 75  OK  src/agents/sub-agent/review-spec.test.ts
 76  OK  src/agents/sub-agent/runner.test.ts
 77  OK  src/agents/sub-agent/self-check-tool.test.ts
 78  OK  src/agents/tool-call-limiter.test.ts
 79  OK  src/agents/tools-html-filename.test.ts
 80  OK  src/agents/tools/b3a-isolation-review.test.ts
 81  OK  src/agents/tools/batch-skill-wiring.test.ts
 82  OK  src/agents/tools/bridge-tools.test.ts
 83  OK  src/agents/tools/html-tools.test.ts
 84  OK  src/agents/tools/skill-assembly-order.test.ts
 85  OK  src/agents/tools/skill-learning-wiring.test.ts
 86  OK  src/agents/trace.test.ts
 87  OK  src/agents/user-skill-execution.test.ts
 88  OK  src/agents/validate-html.test.ts
 89  OK  src/build-bundle.test.ts
 90  OK  src/index.test.ts
 91  OK  src/routes/auth-routes.test.ts
 92  OK  src/routes/b4-isolation-review.test.ts
 93  OK  src/routes/batch-control-routes.test.ts
 94  OK  src/routes/batch-query-routes.test.ts
 95  OK  src/routes/bfix-isolation-review.test.ts
 96  OK  src/routes/c6-isolation-review.test.ts
 97  OK  src/routes/chat-adv1-fn-throw.test.ts
 98  OK  src/routes/chat-adv2-precommit-throw.test.ts
 99  OK  src/routes/chat-c7-fn-catch-escape.test.ts
100  OK  src/routes/chat-guidance.test.ts
101  OK  src/routes/chat-lock-cc3.test.ts
102  OK  src/routes/chat-send-skillbatch.test.ts
103  OK  src/routes/chat-session-routes.test.ts
104  OK  src/routes/cache-stats-routes.test.ts
105  OK  src/routes/config-api.test.ts
106  OK  src/routes/config.test.ts
107  OK  src/routes/debug-routes.test.ts
108  OK  src/routes/debug-token-routes.test.ts
109  OK  src/routes/ipc-llm-config-parsing.test.ts
110  OK  src/routes/learning-plan-routes.test.ts
111  OK  src/routes/map-rename-routes.test.ts
112  OK  src/routes/map-revision-cc4.test.ts
113  OK  src/routes/map.test.ts
114  OK  src/routes/page-import-routes.test.ts
115  OK  src/routes/pages.test.ts
116  OK  src/routes/profile.test.ts
117  OK  src/routes/quiz.test.ts
118  OK  src/routes/reseed-routes.test.ts
119  OK  src/routes/search-routes.test.ts
120  OK  src/routes/skills-routes.test.ts
121  OK  src/routes/trace-routes.test.ts
122  OK  src/routes/wrongbook.test.ts
123  OK  src/services/auth-service.test.ts
124  OK  src/services/bfix-isolation-review.test.ts
125  OK  src/services/bug7-holder-id.test.ts
126  OK  src/services/chat-service-consistency.test.ts
127  OK  src/services/chat-service-session-isolation.test.ts
128  OK  src/services/chat-service.test.ts
129  OK  src/services/commit-message-formatter.test.ts
130  OK  src/services/concurrency/write-lock-abort.test.ts
131  OK  src/services/config-service-guided-learning.test.ts
132  OK  src/services/content-extract.test.ts
133  OK  src/services/content-search-service.test.ts
134  OK  src/services/cross-func-c11-write-lock-serialization.test.ts
135  OK  src/services/cross-func-cc1-revert-vs-session-write.test.ts
136  OK  src/services/cross-func-cc2-lock-primitive.test.ts
137  OK  src/services/cross-func-d1-clone-import-id-consistency.test.ts
138  OK  src/services/cross-func-d2-export-delete-reimport.test.ts
139  OK  src/services/cross-func-d5-concurrent-generator-suffix.test.ts
140  OK  src/services/cross-func-g1-relations-cleanup.test.ts
141  OK  src/services/cross-func-g2-wrongbook-cleanup.test.ts
142  OK  src/services/cross-func-g3-viz-cleanup.test.ts
143  OK  src/services/cross-func-g4-delete-path-cleanup-parity.test.ts
144  OK  src/services/cross-func-v1-old-version-import-conflict.test.ts
145  OK  src/services/cross-func-v2-version-independence.test.ts
146  OK  src/services/cross-func-v3-html-url-rewrite.test.ts
147  OK  src/services/debug/active-turn-registry.test.ts
148  OK  src/services/debug/turn-registry.test.ts
149  OK  src/services/fatal-error-handler.test.ts
150  OK  src/services/learning-plan-service.test.ts
151  OK  src/services/learning-prebuild-service.test.ts
152  OK  src/services/llm-logging-fetch.test.ts
153  OK  src/services/llm-raw-log-service.test.ts
154  OK  src/services/llm.test.ts
155  OK  src/services/llm/list-models.test.ts
156  OK  src/services/llm/llm-concurrency.test.ts
157  OK  src/services/llm/llm-google.test.ts
158  OK  src/services/llm/provider-options-decorator.test.ts
159  OK  src/services/llm/proxy-fetch.test.ts
160  OK  src/services/logger.test.ts
161  OK  src/services/map-reserved-id.test.ts
162  OK  src/services/map/html-archive.test.ts
163  OK  src/services/map/html-archive-migration.test.ts
164  OK  src/services/map-service-move-clone.test.ts
165  OK  src/services/map-service-rename.test.ts
166  OK  src/services/map-service.test.ts
167  OK  src/services/map-snapshot-locks.test.ts
168  OK  src/services/map-sync.test.ts
169  OK  src/services/node-id-utils.test.ts
170  OK  src/services/prebuild-trace-review.test.ts
171  OK  src/services/profile-review-tdd.test.ts
172  OK  src/services/replay-log-service.test.ts
173  OK  src/services/seed-service.test.ts
174  OK  src/services/share-service.test.ts
175  OK  src/services/share/remap.test.ts
176  OK  src/services/skills-service.test.ts
177  OK  src/services/task-batch-concurrency.test.ts
178  OK  src/services/task-batch-service.test.ts
179  OK  src/services/tmp-cleanup-service.test.ts
180  OK  src/services/v5-prebuild-slots.test.ts
181  OK  src/test-cases/02-create-fraction-node/02-create-fraction-node.test.ts
182  OK  src/test-cases/35-node-type-page/35-node-type-page.test.ts
183  OK  src/test-cases/36-multi-html-preserve/36-multi-html-preserve.test.ts
184  OK  src/test-cases/37-merge-nodes/37-merge-nodes.test.ts
185  OK  src/test-cases/38-intermediate-node/38-intermediate-node.test.ts
186  OK  src/test-cases/39-quadratic-equation-multi-page/39-quadratic-equation-multi-page.test.ts
187  OK  src/test-cases/40-long-html-parse-error/40-long-html-parse-error.test.ts
188  OK  src/test-cases/41-max-tokens-truncation/41-max-tokens-truncation.test.ts
189  OK  src/test-cases/55-update-node-with-viz-refs/55-update-node-with-viz-refs.test.ts
190  OK  src/test-cases/56-update-node-auto-viz/56-update-node-auto-viz.test.ts
191  OK  src/test-cases/61-legacy-viz-compatibility/61-legacy-viz-compatibility.test.ts
192  OK  src/test-cases/66-quiz-evaluation/66-quiz-evaluation.test.ts
193  OK  src/test-cases/67-wrongbook-aggregation/67-wrongbook-aggregation.test.ts
194  OK  src/test-cases/70-quiz-two-step/70-quiz-two-step.test.ts
195  OK  src/test-cases/_runner/b4-isolation-review.test.ts
196  OK  src/test-cases/guided-learning-off-fast-path/guided-learning-off-fast-path.test.ts
```

---

## 附录 C：提交建议（供实现 session 参考）

本次为纯路径修复，建议单独一个 commit，message 形如：

```
fix(test): 修正 smoke manifest 中 Skill UI 测试路径（M10 迁移漏改）

scripts/smoke.manifest.json frontend 段两条路径仍指向 SettingsPanel/，
M10（8644629）已将 Skill UI 测试迁至 SkillsPanel/，导致 smoke 快圈静默
漏跑 21 条用例。改为 SkillsPanel/ 后 frontend:manifest 348 -> 369。
[测试:smoke:passed]
```

若采纳 §3.2 的可选防御，另开一个 commit，避免与本修复耦合。


