# S0 正交场景设计 — 截图视觉审核（前置改动）

> Phase: **S0**（Phased Mode 第 0 阶段）
> 日期：2026-10-05
> 主设计文档：`plan/tmp/2026-10-05-截图视觉审核-实现设计方案.md`（§18.2 定义 S0 范围）
> 本文件只覆盖 **S0 的 5 个前置改动**的正交维度与用例选型。

---

## 0. S0 范围

| ID | 任务 | 类型 | 依赖 |
|---|---|---|---|
| S0.1 | `attachments/` 加入 per-user git 的 `.gitignore`（D-6） | 后端（修既有 bug） | 无 |
| S0.2 | chromium 可用性探测 + 环境要求（G3） | 后端 + 文档 | 无 |
| S0.3 | config 加 `visual_review_mode` + lazy 迁移（D-2） | shared + 后端 + 文档 | 无 |
| S0.4 | `buildSubAgentLlmConfig` 补 `vision` 透传 | 后端（修既有缺口） | 无 |
| S0.5 | `vision: false` 被 PUT 抹掉（**已缩范围**，见 §0.1） | 前端 | 无 |

五项**互不依赖**，可各自独立提交。

### 0.1 ⚠️ 设计阶段发现：S0.5 的原始方案是**有害的**，已缩小范围

主设计文档 §18.2 把 S0.5 写成"修 `vision` checkbox 写不出 `false`"，审计报告的建议是"未勾选时写 `vision: false`"。**这个建议不能照做**，因为它会破坏向后兼容：

- 现状语义（`shared/src/schemas/config.ts:31-37`）：**缺席 = 未知 → 放行**；只有显式 `false` 才拒收
- 若改成"未勾选 → 写 `false`"：**所有从未碰过该勾选框的老用户，只要打开设置页保存一次，就会把自己的聊天发图功能关掉**（他们的模型可能支持图片，只是没勾过）
- 这正是"缺席=放行"当初存在的理由（注释原文："兼容老配置"）

**真正要修的 bug 更窄**：盘上**已经是 `vision: false`** 的配置（只能来自导入或手改 `config.json`），在设置页保存时会被 **PUT 全量替换**抹掉，语义从"拒收"静默翻回"放行"。

✅ **S0.5 缩小为**：**保留已有的 `false`**——加载到 `false` 就记住，保存时仍写 `false`；未声明的仍保持未声明。不动"未勾选"的语义，零向后兼容影响。

> **对本功能的影响说明**：因为 D-4 选了 fail-closed（`vision === true` 才跑视觉审核），`absent` 与 `false` 都等于"不跑"，所以**这个 bug 对本功能是良性的**。S0.5 纯粹是修一个我们顺带发现的既有缺陷，可独立评审、也可推迟。

---

## 1. 正交维度分析

### S0.1 `attachments/` 加入 gitignore

**上下文**：per-user git 仓库根 = `{dataDir}/{userId}`；`.gitignore` 由代码写入，常量在 `services/git-state-service.ts:15-20`；`ensureRepo` 会把常量**retro-apply 到已存在的仓库**（`:138-140`）；提交用 `git add -A`（`:157,406`），且**每条聊天消息**都会触发 `pre-prompt:` 提交（`routes/chat-send-routes.ts:247`）。

| 维度 | 取值 | 是否正交 |
|---|---|---|
| **D1 仓库生命周期** | 新建仓库（首次 `ensureRepo`）/ 已有仓库（需 retro-apply） | ✅ 独立（老仓库是回归风险点） |
| **D2 路径归属** | `attachments/` 下的文件 / 其它目录下的文件 | ✅ 独立（要证明是"精准忽略"而非"误伤"） |
| **D3 操作序列** | 单次 `ensureRepo` / 重复 `ensureRepo`（幂等） | ✅ 独立（重复调用不能把 gitignore 追加成 2 份） |

**判定**：3 个正交维度。D1×D2 是关键组合（老仓库 + attachments 必须被忽略）。

### S0.2 chromium 可用性探测

**上下文**：Playwright 是 backend 的 devDependency；`validate-html.ts:28-38` 现有的 `isPlaywrightAvailable()` 是 **fail-open**（不可用时返回 `passed:true`）。我们要求的是 **fail-closed + 显式可见**（§17.8.5）。

| 维度 | 取值 | 是否正交 |
|---|---|---|
| **D1 依赖可得性** | `import("playwright")` 成功 / 失败 | ✅ 独立 |
| **D2 浏览器可启动性** | chromium 能启动 / 启动抛错 | ✅ 独立（与 D1 是**两层**：包在但浏览器没装） |
| **D3 探测结果缓存** | 首次探测 / 后续复用缓存 | ✅ 独立（探测有成本，不能每次调都启浏览器） |
| **D4 失败语义** | 返回 `{available:false, reason}` / **不抛异常**打断调用方 | ✅ 独立（探测本身失败 ≠ 主流程失败） |

**判定**：4 个正交维度。**D1×D2 是两层独立失败**——"包没装"和"包在但浏览器二进制没装"必须能区分，否则报错信息无法指导用户（前者 `npm install`，后者 `playwright install chromium`）。

### S0.3 config `visual_review_mode` + lazy 迁移

**上下文**：zod 字段带 `.default("auto")`（D-4 决策：默认打开 = auto）；lazy 迁移写在 `services/migration/pure.ts` 的 `upgradeSingleConfigData()`（照 `page_generation_style` 的 `:198-203` 写法，注释明确 "without touching `_version`"）；每次读配置时执行（`services/config-service.ts:6,23,34`）。

| 维度 | 取值 | 是否正交 |
|---|---|---|
| **D1 配置存量形态** | 无 `config.json` / 有但无 `content_gen` / 有 `content_gen` 但无该字段 / 已有该字段 | ✅ 独立（4 种存量，前 3 种走 lazy 补齐） |
| **D2 字段取值** | `off` / `auto` / `always` / 非法值（应被拒或回落默认） | ✅ 独立（枚举校验） |
| **D3 迁移幂等** | 连续读 2 次 / 读后写回再读 | ✅ 独立（幂等是 lazy 迁移的硬要求） |
| **D4 默认值语义** | 新建配置走 zod `.default` / 老配置走 lazy 补齐 —— **两条路必须得到同一个值** | ✅ 独立（**这是最容易出错的一条**：两处默认值写不一致） |
| **D5 与既有字段共存** | 同 `content_gen` 内既有 3 个字段不受影响 | ✅ 独立（回归保护） |

**判定**：5 个正交维度。**D4 是高危**：zod default 与 lazy 迁移是**两个独立的默认值来源**，历史上 `page_generation_style` 就是两处都写了。必须有测试锁死"两条路同值"。

### S0.4 `buildSubAgentLlmConfig` 补 `vision`

**上下文**：`agents/tools/subagent-llm-config.ts:63-74` 是**白名单手拼**（历史事故：丢了 `proxy_url` 导致 opencode-go 地理封锁，见文件头注释）。要加 `vision`，且**不能破坏已有透传**。

| 维度 | 取值 | 是否正交 |
|---|---|---|
| **D1 `vision` 取值** | `true` / `false` / `undefined` | ✅ 独立 |
| **D2 既有字段回归** | `proxy_url` / `openai_store` / `thinking_mode` / `thinking_budget` 仍透传 | ✅ 独立（**这是本文件的核心风险**，加字段时最容易碰坏） |
| **D3 类型防御** | `vision` 是非 boolean（如字符串 `"true"`）→ 应被丢弃为 `undefined` | ✅ 独立（该文件全部字段都有 `asXxx` 类型防御） |

**判定**：3 个正交维度。**D2 是硬回归门**——该文件的整个存在理由就是"别再丢字段"。

### S0.5 保留已有 `vision: false`（缩小后）

**上下文**：`SettingsPanel.tsx` 的写入在 `:316-319`（提交）与 `:570-572`（连通性测试）；回填在 `:223`（`setVision(cfg.vision === true)`）；PUT 是全量替换（`:311` 注释）。

| 维度 | 取值 | 是否正交 |
|---|---|---|
| **D1 加载时的盘上值** | `true` / `false` / `undefined`（未声明） | ✅ 独立（三态，且**保存后必须保持不变**） |
| **D2 保存往返** | 加载 → 立即保存 → 盘上值不变（三态各自） | ✅ 独立（**这就是要修的 bug**） |
| **D3 用户主动改动** | 未勾 → 勾（`undefined`→`true`）/ 已勾 → 取消勾（`true`→`undefined`，**不是 false**） | ✅ 独立（保持"取消勾 = 回到未声明"的既有语义） |

**判定**：3 个正交维度。**D2 是核心**（三态往返不变）；**D3 锁死"取消勾 ≠ false"**，防止实现时误把取消勾写成 `false`（那就退回了 §0.1 说的有害方案）。

---

## 2. 维度汇总与用例选型

| 任务 | 正交维度数 | 用例数 | 高危维度（必须含边界/非法输入） |
|---|---|---|---|
| S0.1 | 3 | 5 | D1（老仓库 retro-apply） |
| S0.2 | 4 | 7 | D1×D2（两层独立失败）、D4（不抛异常） |
| S0.3 | 5 | 9 | D2（非法枚举）、D4（**两条默认值路径同值**） |
| S0.4 | 3 | 6 | D2（既有字段回归）、D3（类型防御） |
| S0.5 | 3 | 5 | D2（三态往返）、D3（取消勾 ≠ false） |
| **合计** | | **32** | |

> 数量是**参考不是门槛**（Skill 明确"coverage over count"）。硬门是：每个正交维度 ≥1 个用例；每个高危类别 ≥1 个边界/非法输入用例。

---

## 3. 高危类别覆盖检查（Skill Step 3 硬门）

| 高危类别 | S0 中的对应 | 覆盖用例 |
|---|---|---|
| 状态转换（合法+非法） | S0.3 D1 四种存量形态；S0.5 D1 三态 | S0.3-1..4、S0.5-1..3 |
| 异常/错误路径 | S0.2 D1/D2 两层失败 | S0.2-1..5 |
| 时序/顺序竞态 | S0.1 D3 重复 `ensureRepo`；S0.3 D3 幂等 | S0.1-4、S0.3-6 |
| 空/null/初始态 | S0.3 D1 无 `config.json`；S0.4 D1 `undefined` | S0.3-1、S0.4-3 |
| 幂等（同事件两次） | S0.1 D3、S0.3 D3 | S0.1-4、S0.3-6 |
| 边界输入（空/单元素/最大/off-by-one） | S0.3 D2 非法枚举；S0.4 D3 非 boolean | S0.3-5、S0.4-5 |

**6/6 类别均有覆盖** ✅

---

## 4. 预期会碰到的既有测试（提前列出，避免返工）

| 改动 | 会被影响的既有测试 | 预期处理 |
|---|---|---|
| S0.1 | `git-state-service` 相关测试（如有 gitignore 断言） | 更新期望值 |
| S0.2 | 新增文件，无既有影响 | — |
| S0.3 | `shared/src/schemas/config.test.ts`（新增字段）、`data-migrators.test.ts`（如断言 config 形状）、`config-service` 测试 | 追加而非修改 |
| S0.4 | `subagent-llm-config.test.ts`（**现有断言逐字段比对，加字段会红**） | 更新期望对象 |
| S0.5 | `SettingsPanel.vision.test.tsx` 的 **V3**（"不勾选保存 → payload 不含 vision 字段"） | V3 语义**不变**（未勾选仍不发），但要**新增**"已加载 false → 保存仍为 false"的用例 |

> ⚠️ S0.4 与 S0.5 都会**触碰既有测试的期望值**——这是"加字段/改行为"的必然代价，不是回归。改动前先确认现有断言的确切内容。

---

## 5. 不做的事（S0 边界）

- ❌ 不建 `visual-review/` 的 capture/critic/pipeline（S1/S2/S3）
- ❌ 不加提示词变体、不改 Skill instructions（S6）
- ❌ 不做设置页的 `visual_review_mode` UI（S5）——S0.3 只加配置字段与 lazy 迁移，不加 UI
- ❌ 不修 `validate-html.ts` 的 `abortSignal` 缺失（S1.1 顺手做，因为它属于 browser 生命周期）
- ❌ 不做 attachments 的配额/GC（D-6 已定：另议）
