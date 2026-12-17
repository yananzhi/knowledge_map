# S1 正交场景设计 — capture：截图能力

> Phase: **S1**（Phased Mode 第 1 阶段）
> 日期：2026-10-05
> 主设计文档：`plan/tmp/2026-10-05-截图视觉审核-实现设计方案.md`（§18.3 定义 S1 范围，§6/§7 给出技术方案）
> 前置：**S0 已完成**（`browser-availability.ts` 提供能力探测；`visual_review_mode` 配置字段就位）
> 本章只覆盖 S1（页面 → 截图字节）的正交维度与用例选型。**不含任何 LLM 调用**——critic 属 S2。

---

## 0. S1 范围与最大价值点

**S1 是本功能技术前提**：如果截图截不对（截错区域、动画看不到、交互态拿不到），后面 S2 的视觉评审再强也没用。

**S1 的独特优势：完全可在无 LLM 下验收。** 产出是图片文件，肉眼 + 哈希即可判定对错。因此 S1 的测试应该是**确定性、可自动断言**的。

| ID | 模块 | 职责 |
|---|---|---|
| S1.1 | `capture/browser.ts` | chromium 启停 + **abort 接入**（照 `ask-user-tool.ts:164-220` 形状） |
| S1.2 | `capture/load-page.ts` | `file://` 加载 + **等数学渲染就绪** |
| S1.3 | `capture/net-policy.ts` | **网络白名单**（D-1：只放行 `cdn.jsdelivr.net`） |
| S1.4 | `capture/targets.ts` | 容器发现 + 意图属性 + **三类动画分类** + 按钮发现 |
| S1.5 | `capture/frames.ts` | 三类动画多帧采集 |
| S1.6 | `capture/interact.ts` | 点按钮 → 逐步多帧 |
| S1.7 | `capture/code.ts` | 按容器抽代码（`outerHTML`，**交互前**） |
| S1.8 | `image-encode.ts` | canvas 缩放 + JPEG 阶梯（零依赖） |
| S1.9 | `capture/montage.ts` | filmstrip 拼图（第二个 chromium page） |
| S1.10 | `capture/persist.ts` | 落盘到 `attachments/`（**只落盘，不挂会话消息**） |

---

## 1. 正交维度分析

### D1 页面加载（S1.2）

| 取值 | 说明 |
|---|---|
| 文件存在且正常加载 | 主路径 |
| 文件不存在 | 应返回**明确失败**，不是抛异常穿透 |
| 加载超时 | 复用/新增超时字段（§17.8.10：用独立 `screenshot_timeout_ms`） |
| 页面 JS 抛错 | 不应阻断截图（页面可能只是动画坏了，版面仍可审） |

**下含子维度 D1'：数学渲染就绪**
| 取值 | 说明 |
|---|---|
| KaTeX 已渲染（`.katex` 存在或 `__katexReady`） | 正常 |
| 等待超时（**离线/内网 CDN 不可达**） | **必须降级继续截图**，不能失败——否则离线环境完全不可用 |
| 页面无公式 | 不应因为等不到 `.katex` 而白等满超时（需同时检测"无公式可等"） |

> ⚠️ D1' 的第三个取值容易被漏：一个纯文字页永远不会有 `.katex`，若无脑 `waitForFunction(timeout)` 就会**每次都白等满超时**。必须能区分"还在渲染"与"根本没有公式"。

### D2 网络策略（S1.3）—— D-1 决策的落地

| 取值 | 期望 |
|---|---|
| 非白名单外部域（如 `evil.example.com`） | **abort**（隐私/SSRF 防护） |
| 白名单域 `cdn.jsdelivr.net` | **放行**（否则公式渲染不出 → 假阳性） |
| 白名单子域/其它路径（`cdn.jsdelivr.net/npm/...`） | 放行（同一域） |
| `file://` 同源资源 | 放行 |
| 页面无任何外部请求 | 正常（不应因"没拦到东西"报错） |

**高危**：白名单判定若用 `includes("cdn.jsdelivr.net")` 字符串匹配，`https://evil.com/?x=cdn.jsdelivr.net` 会**误放行**。必须解析 URL 取 hostname 比对。

### D3 目标容器发现（S1.4）

| 取值 | 期望 |
|---|---|
| 0 个 `.animation-container`（**纯文字页，合法**） | 不报错；整页截图仍产出（§17.8.8 结论） |
| 1 个 | 正常 |
| 多个 | 全部产出，顺序稳定 |
| 容器带 `data-viz-intent` / `data-viz-kind` | 一并抽出 |
| 容器**不带**这两个属性（老页面） | 仍采集；意图为 `null`（S2 降置信度） |
| 容器 **0 尺寸** | **跳过**（`self_check` 已先拦，此处不应产出空图） |

### D4 动画分类（S1.4）—— **三类必须独立探测**

| 取值 | 探测依据 |
|---|---|
| WAAPI / CSS `@keyframes` | `el.getAnimations({subtree:true}).length > 0` |
| **SVG SMIL** | `el.querySelectorAll("animate,animateTransform,animateMotion,set").length > 0` |
| canvas / rAF | `canvas` 存在 |
| 静止无动画但有按钮 | **"有按钮"本身是交互信号**（§7.5.2 实测：4 容器中 3 个属于此类） |
| 多类混合在同一容器 | 三类都要采 |

**高危（实测已证）**：
- `getAnimations()` **看不见 SMIL**（返回 0）→ 只按 CSS 判断会漏采
- CSS `transition` 在**静止时不存在**（`CSSTransition` 只在过渡中）→ 静止探测会严重低估

### D5 多帧采集（S1.5）

| 取值 | 期望 |
|---|---|
| **`infinite` 动画** | **不得抛 `non-finite`**（实测：`activeDuration` 对 infinite 是 `Infinity`，直接赋 `currentTime` 抛 TypeError） |
| 有限次动画 | 窗口 = `iterationDuration × iterations + delay` |
| 时长 > 上限（3000ms） | 截断到上限 |
| 时长 = 0 / 无有效时长 | 用默认窗口，不除零 |
| SMIL | `pauseAnimations()` + `setCurrentTime(秒)` |
| canvas/rAF | `page.clock` 或**非均匀**真实等待（防采样混叠） |

**判定"真的动了"**：帧的**整段字节哈希**必须互异。⚠️ 不能用 PNG 头（前 24 字节所有 PNG 都一样——实测踩过）。

### D6 交互采集（S1.6）

| 取值 | 期望 |
|---|---|
| 容器内无按钮 | 不做交互采集（不是错误） |
| 有 1 个 / 多个按钮 | 各点一次，每次截一帧 |
| 点击后画面无变化（幂等按钮） | 帧相同是**合法结果**，不报错 |
| 点击触发导航 / 弹窗 / 抛异常 | **必须容错**：捕获后继续，不能让单个坏按钮炸掉整轮 |
| 交互后状态污染 | **每个容器交互采集后重新加载干净页面** |
| 按钮选择器 | `button, .interactive, [class*=btn], [id^=btn-]`（仓库既有命名约定） |

### D7 代码抽取（S1.7）

| 取值 | 期望 |
|---|---|
| **抽取时机** | **必须在任何交互之前**（实测：IIFE 结尾的 `render()` 会改 DOM，交互后拿到的是运行态） |
| 大容器 | 按 B1 决策**不设严苛上限**，但要能报告体积 |
| 含 `<style>`/`<script>` | 原样包含（作者源码文本，执行不改它） |
| 容器不存在（采集后 DOM 变了） | 返回 null，不抛 |

### D8 图像编码（S1.8）

| 取值 | 期望 |
|---|---|
| 长边 > 1568 | 缩到 1568 |
| 长边 ≤ 1568 | **不放大**（`withoutEnlargement` 语义） |
| 超字节预算 | 按质量阶梯 `[85,75,60]` 降质 |
| 全部超限 | 取最小的那个（**不失败**） |
| 非整数缩放 | 取整到 ≥1px，不产生 0 尺寸 |

### D9 拼图（S1.9）

| 取值 | 期望 |
|---|---|
| 1 帧 | 仍然成图（不崩） |
| 4 帧 | 网格排布正确 |
| 标注 | 每帧带 `t = {ms}ms` 或 `step {n}`（critic 靠它判断时序） |
| 帧尺寸不一致 | 不应错位 |

### D10 落盘（S1.10）

| 取值 | 期望 |
|---|---|
| 同图两次 | 内容寻址 → **同一个 `att_*` id**（去重） |
| **不得挂会话消息** | `chat-sessions/**` 里**不得出现** `att_*` 引用（§5.3 硬约束） |
| 文件名 | 含 nodeId / 容器 id / 帧序号，便于人肉定位 |

### D11 取消与资源（S1.1）

| 取值 | 期望 |
|---|---|
| 正常结束 | chromium 被关闭，**无残留进程** |
| 采集前已 abort | 立即返回，不启浏览器 |
| 采集中 abort | chromium 被 **kill**（不是等超时） |
| 异常路径 | `finally` 仍关闭浏览器；`removeEventListener` 摘干净（不泄漏监听） |
| 能力缺失 | **fail-closed 报"无法审核"**，绝不报"通过"（§17.8.5） |

---

## 2. 维度汇总

| 维度组 | 正交维度数 | 用例数 |
|---|---|---|
| D1 加载 + D1' 数学渲染 | 4 + 3 | 7 |
| D2 网络策略 | 5 | 6 |
| D3 容器发现 | 6 | 6 |
| D4 动画分类 | 5 | 6 |
| D5 多帧采集 | 6 | 8 |
| D6 交互采集 | 6 | 7 |
| D7 代码抽取 | 4 | 4 |
| D8 图像编码 | 5 | 6 |
| D9 拼图 | 4 | 4 |
| D10 落盘 | 3 | 3 |
| D11 取消与资源 | 5 | 6 |
| **合计** | **53** | **63** |

> 数量是参考不是门槛（Skill：coverage over count）。硬门 = 每个正交维度 ≥1 用例 + 6 个高危类别各 ≥1 边界/非法输入用例。

---

## 3. 高危类别覆盖检查（Skill Step 3 硬门）

| 高危类别 | S1 中的对应 |
|---|---|
| 状态转换（合法+非法） | D4 三类动画 + 混合；D6 点前/点后 |
| 异常/错误路径 | D1 文件不存在/超时；D6 按钮抛异常；D11 异常仍关浏览器 |
| 时序/顺序竞态 | D1' 渲染就绪 vs 超时；D2 路由拦截时机；D11 abort 竞态 |
| 空/null/初始态 | D3 0 容器；D5 时长 0；D6 无按钮；D9 1 帧 |
| 幂等 | D6 幂等按钮；D10 同图去重；D11 重复 abort |
| 边界输入 | D8 缩放取整/不放大/全超限；D2 URL 误放行；D5 infinite |

**6/6 覆盖** ✅

---

## 4. 技术红线（来自实测与审计，实现时不得违反）

| # | 红线 | 来源 |
|---|---|---|
| 1 | **禁止继承 `validate-html.ts` 的 fail-open**（playwright 缺失返回 `passed:true`） | §17.8.5 |
| 2 | `infinite` 动画**不得**用 `activeDuration` 当 `currentTime` | 实测（抛 `non-finite`） |
| 3 | `getAnimations()` **看不见 SMIL**，必须独立探测 | 实测（返回 0） |
| 4 | 帧哈希必须用**整段字节**，不能用 PNG 头 | 实测（前 24 字节恒同） |
| 5 | 网络白名单必须**解析 hostname**，不能 `includes` 字符串 | §17.4 D-1 |
| 6 | 代码抽取**必须在交互之前** | 实测（IIFE 会改 DOM） |
| 7 | 交互采集后**重新加载**干净页面 | §7.5.3 |
| 8 | 截图**只落盘**，绝不挂会话消息 | §5.3 |
| 9 | abort 必须真 kill chromium，且 `removeEventListener` 摘净 | §17.8.6 |
| 10 | 无容器是**合法态**，不是错误 | §17.8.8 |
| 11 | **`page.waitForFunction(fn, arg, options)` 的选项是第三个参数**——传成第二个会**静默失效**、走 Playwright 默认 30s 超时 | 实现中实测（见下） |

### 4.1 实现中实测到的坑（补充红线）

**坑 11：`waitForFunction` 的 options 位置传错会静默失效**

S1.2 首版写成 `page.waitForFunction(expr, { timeout: mathWaitMs })` ——选项被当成了传给页面函数的 `arg`，于是 `mathWaitMs` 完全不生效，走 Playwright 默认 **30 秒**。

- **症状**：本该 600ms 的用例跑了 **30.7 秒**；整个测试文件从预期的 ~7s 变成 **67s**。
- **生产影响**：离线/内网环境下每个页面"等公式"白挂 30 秒；批量建几十页时会累积成分钟级无谓等待。而且**不会报错**——只是慢，极难归因。
- **修法**：`page.waitForFunction(expr, undefined, { timeout })`。
- **回归锁**：用例里加**耗时断言**（`elapsed < 5000`），而不只是断言结果——纯结果断言**抓不到这个 bug**（首版 8/8 全绿却慢 10 倍）。

> 教训：**带超时的 API，测试必须断言"超时真的生效"（耗时），不能只断言结果。** 否则"忽略超时参数"这类 bug 会一直绿着。

**坑 12：`page.evaluate` 传"裸函数表达式字符串"会返回 undefined**

S1.5 首版把 `(sel) => {...}` 作为字符串传给 `page.evaluate(expr, arg)`。Playwright 对**字符串**按"表达式"求值 ⇒ 得到函数对象 ⇒ 无法序列化 ⇒ 返回 `undefined`，`arg` 被忽略。症状是 5 个用例报 `Cannot read properties of undefined (reading 'waapi')`。

- **修法**：改成**自调用表达式** `(${fnBody})(${JSON.stringify(arg)})`（与 `MATH_STATE_PROBE` / `TARGETS_PROBE` 同款）。
- 一般规律：**要传参就用真函数**（`page.evaluate((a) => ..., arg)`）；**要传字符串就自调用**。两者不能混。

**坑 13：等距**含端点**采样会造成周期动画的采样混叠（主设计 §7.3 的预警在此成真）**

S1.5 首版用 `t_i = window × i/(n-1)`（含两端）。实测：

| 动画 | 4 帧实际得到 | 原因 |
|---|---|---|
| `slide 2s linear infinite` | **3 种** | `t=0` 与 `t=2000` 是同一相位 |
| `slide 1s linear 3`（窗口 3000ms） | **1 种** | `0/1000/2000/3000` 全落在迭代边界上 |

- **修法**：改用 `t_i = window × i/n`（**不含右端点**），让 n 帧落在 n 个不同相位上。
- **代价**：看不到精确终态。对"审核动画对不对"而言，**看到 n 个不同相位**比看到终态更有价值。
- **回归锁**：单测断言"首末帧不得同相位"、`[0, window)` 内；集成测断言 4 帧哈希**互不相同**。

**坑 14：整页截图会瞬时失败，不能让它升级成整次采集失败**

实测 seed 页（1280×7405）偶发 `Protocol error (Page.captureScreenshot): Unable to capture screenshot`，
**重试即成功**（两次重试都得到 392.8 KB）。

- **症状**：`capturePage` 直接抛错，整次采集报废——而问题与页面内容无关。
- **修法**：`captureFullPageWithFallback` —— 重试一次 → 仍失败则退化为**视口截图** + warning（有图总比没图强，且 warning 进 trace）。
- **一般规律**：**长页面的 fullPage 截图是不可靠操作**，任何调用点都要有兜底。

**坑 15（跨功能冲突，设计文档 §17 的预言成真）：`saveImages` 的 8 张上限会拒掉截图批次**

`attachment-service.saveImages` 复用**聊天消息**的 `CHAT_MESSAGE_MAX_IMAGES = 8` 作为单批上限，
且**整批原子拒绝**。而一次页面采集实测产出 **11 张**（整页 1 + 4 容器 × 帧/步），
直接撞上限 → `一次最多发送 8 张图片（收到 11 张）` → **整批落盘失败**。

- 该上限本是为"一条聊天消息带几张图"设计的，对"截图批次"语义上并不适用。
- **修法**：`chunkForPersist` 按 `CHAT_MESSAGE_MAX_IMAGES` 自动切块（继续复用经过校验的 `saveImages`，比另写落盘稳妥）。
- **回归锁**：落 17 张必须全部成功；`chunkForPersist` 的空输入/边界/非法批大小（0、负数）都要有断言。
- **推广**：**复用别的模块的入口时，要连带检查它继承的业务约束**——这类限制不会在类型上体现。

---

## 4.2 S1 实测产出（供 S2 定预算）

在真实 seed 页（4 容器）上跑完整 `capturePage` 的实测值：

| 项 | 实测 |
|---|---|
| 整页 PNG | **392.9 KB**（1280×7405） |
| 整页编码后（长边 1568） | **61.4 KB @ 340×1568** ← 宽只剩 340px，**印证整页对图形细节无用** |
| PNG 原始总量（整页 + 全部帧） | **679.3 KB** |
| **发模型的图片总量** | **277.9 KB**（整页 + 4 静态 strip + 2 交互 strip） |
| **代码总量** | **24759 字符 ≈ 7074 token** |
| 落盘 | 11 张（切块后成功） |
| 交互失败 | 1 个按钮（3 个中 1 个），**容错未中断** |

→ S2 的默认图片预算可定：**总图 ≤ 8 张**（实得 7 张）、**总字节 ≈ 280 KB**、**代码 ≈ 7k token**。
→ 容器实测：2 个有按钮（交互驱动型）、1 个有 WAAPI 动画、4 个都有代码；**无一个带 `data-viz-intent`**（该属性属 S6，尚未实现）。

---

## 5. 测试策略

**纯逻辑与 IO 分离**，让绝大多数用例不需要真浏览器：

| 层 | 测试方式 | 占比 |
|---|---|---|
| 纯函数（URL 白名单判定、动画窗口计算、编码目标尺寸、拼图网格、容器数据整形） | 单测，零依赖，快 | 多数 |
| 真实浏览器（加载 / 三类动画 / 交互 / abort / 落盘） | 用**真实 seed 页面** + 小型 fixture；每个用例自建 chromium | 少数但关键 |

**真实 fixture 选择**：
- `packages/backend/seed/nodes/math-number-big-intro-b/math-number-big-intro.html`（4 容器、有按钮、CSS transition 驱动）
- `packages/backend/src/test-cases/57-single-file-intro-generation/recorded-responses.json` 里的 **SMIL** 片段（构造 fixture）
- 自建最小 fixture 覆盖 canvas/rAF 与 WAAPI

---

## 6. 不做的事（S1 边界）

- ❌ 不调任何 LLM（critic 属 S2）
- ❌ 不做 pipeline 编排（S3）
- ❌ 不接线到 agent-flow / orchestrator（S4）
- ❌ 不做开关三层门禁与 UI（S5）——S1 只消费 S0 已就位的 `visual_review_mode` 语义
- ❌ 不改提示词（S6）
- ❌ 不做 attachments 配额/GC（D-6 已定另议）
