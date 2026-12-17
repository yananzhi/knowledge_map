# 基础设施 M2–M6 剩余开口项（2026-09-15）

> **前置状态（不要重做）**：M0–M6 已全部落地并推送（`origin/dev` 已含，自检命令见文末）；工作树干净。
> 归档索引：`plan/tmp/2026-09-15-m{0-cache-spike,1-baseline,2-lock,3-file-source,4-multiroot,5-hot-reload,6-harness}.md` + `plan/tmp/2026-09-15-m6-baseline.md` / `m6-baseline.json`。
> 本文件只列**未做 / 已裁决待实施**项：每项含 症状 → 证据 → 根因 → 修法 → 验收 → 复现命令 → 红线。
>
> **通用约定**
> - Node 必须 v20.19.1（本机 `C:\Users\HONOR\AppData\Local\nvm\v20.19.1`，PATH 里默认的是 v22，别用）；后端命令 cwd = `packages/backend/`。
> - 提交流程（仓库强制）：`commit` → `git fetch && git rebase origin/dev`（记 before/after）→ 有变动才 `node scripts/test.mjs smoke` 全绿 → `git commit --amend` 补 `[测试:smoke:passed]` → `git push origin dev`。纯文档改动不跑 smoke、不带测试标签。
> - 铁律：**不为 flake 放宽断言**；不改提示词一字；不增删工具；同一 flake 连续复现再动手。
> - 环境基线：`node scripts/test.mjs smoke`（~160s）、`node scripts/test.mjs backend`（~445s，2742 用例）当前全绿。
>
> **决策记录（2026-09-15，用户已拍）**
> 1. **O1 代理已启动**（`127.0.0.1:18889`）⇒ 直接执行录制命令即可，无需再决策。
> 2. **O4 项目 Skill 随包发布**（不走"仅 dev"口径）⇒ 实施做法已在 O4 内写死（1 处 yml + 打包验证），生产代码零改动。
> 3. O2（v6 race）/ O3（warn 噪音）/ O5（NUL 转义）/ O6（基线重算）保持原建议，未变更。
>
> **收口状态（2026-09-15，本次实施）**
> | 项 | 状态 | 一句话结论 |
> |---|---|---|
> | O1 | ✅ 完成 | `recorded-responses.json` 已录制并进 git；`only-cached` 回放 PASS（batch completed 4/4） |
> | O2 | ✅ 完成 | 测试侧改「轮询读到清单才断言」；新增复现用例（首读落空→重读命中）；断言语义未放宽 |
> | O3 | ✅ 完成 | 用户根缺席 warn 降为「每进程每根一次」；单测 + 真实接线 3-turn 回归（含反向 mutation 验证） |
> | O4 | ✅ 完成 | `electron-builder.yml` 增 `backend/skills` extraResources；干净重打包 + packaged-e2e 8/8 PASS，资产落位已核 |
> | O5 | ✅ 完成 | 3 个裸 NUL 改 `\u0000` 转义；文件回到纯文本；金标三元组逐位不变 |
> | O6 | ⏸ 无需动作 | 本次无 run1 装配变更（O3 只动日志、O5 运行期字节不变、O4 只动打包），基线仍有效 |
> | O8 | 🆕 记录待复现 | 全量并发下 `batch-job-tools.test.ts` 撞到 1 次既有 unhandledRejection（与本次改动无关），详见文末 O8 |
>
> **O2 验收实数（2026-09-15）**：`node scripts/test.mjs backend` ×5 = 4 绿（2749/2749）+ 1 红（红的是 O8，非 v6 用例；v6 用例 5 次全过）；`v6-failure-paths.test.ts` 单跑 ×10 = 10/10 绿（5 用例/次）。改动前该文件在 M5 交付时是「全量里恒红的那一个」，现已不再复现。

---

## O1（高）M6 真机哨录制缺席 —— 代理已由用户启动，直接补录

**状态更新（2026-09-15，用户）**：本地代理 `127.0.0.1:18889` **已启动** → 本项不再是环境阻塞，只需执行下面的录制命令。
（若仍失败，先确认端口在听：`Test-NetConnection 127.0.0.1 -Port 18889`。）

**症状**：`packages/backend/src/test-cases/m6-trigger-batch/recorded-responses.json` 不存在（此前代理未监听，真机跑不通）。

**历史证据（原始行，修好代理后应消失）**
```
[llm-fetch] NETWORK_ERROR url=https://opencode.ai/zen/go/v1/responses error="fetch failed" durationMs=30
[llm-fetch] network error, retrying attempt=1 maxAttempts=200 provider=opencode-go err="fetch failed"
```
- 已完成的替代验证：`only-cached` 跳过路径 PASS（1 skipped / 0 fail，0 token）；单文件 `tsc --noEmit --strict` 0 error。

**执行（记录用例已就位，零代码改动）**
```powershell
cd packages/backend
$env:PATH = "C:\Users\HONOR\AppData\Local\nvm\v20.19.1;" + $env:PATH
$env:TEST_REAL_MODE = "force-real-and-record"
node --import tsx --test src/test-real/m6-trigger-batch-real.test.ts   # 真机，最长 15min batch poll
Remove-Item Env:TEST_REAL_MODE
node --import tsx --test src/test-real/m6-trigger-batch-real.test.ts   # only-cached 回放，应 0 token 通过
```
- 验收：`recorded-responses.json` 进 git（`.gitattributes` 已锁 LF）；回放 PASS；`npm test` / `smoke` 仍全绿（录制不影响 mock 门）。
- **已知边界（重要）**：录制只覆盖 run1/run2 路由段；`start_batch` 起的后台 planner/sub 走磁盘 `real-llm`，`RunCaseOptions.skillBatch` 只有布尔槽位（`src/test-cases/_runner/run-case.ts:133,486,748`），**故 only-cached 回放不是端到端 0 token**。若要端到端回放，给 `RunCaseOptions`（+ `src/test-real/_helpers.ts:51` 的 `runRealCase`）加 `plannerModelOverride` / `subAgentModelOverride` 槽位，参照 mock 侧 `batchWiring()`（`packages/backend/src/agents/skill-batch-flow.test.ts:76-81`）的写法。该改动属**测试框架增强**，不碰生产。

**红线**：不要为了让用例通过而改成 mock LLM —— 哨兵的用途就是真机形状。

**完成（2026-09-15）**
- 录制：`TEST_REAL_MODE=force-real-and-record` 真机跑通（run1 `activate_skill` → run2 `start_batch`，agent 侧 2 条 assistant）；`recorded-responses.json` 落 `packages/backend/src/test-cases/m6-trigger-batch/`（v2 格式，prompt_hash 已记）。
- 回放：默认 `only-cached` 跑通 —— `batch … status=completed total=4 ok=4 fail=0`，`# pass 1 / fail 0 / skipped 0`。
- **观察（未处理，留给后续）**：首次回放曾在一处失败，进程 ~50s 退出且磁盘上批次停在 `running`（怀疑是回放期 `queryBatchJob` 读到后台正在写的 batch JSON，或后台 orchestrator 的未捕获异常）。按本文件铁律「同一 flake 连续复现再动手」**未修**，仅记录；第二次回放全绿。

---

## O2（高）`v6-failure-paths` 既有 race flake（全量并发负载下偶发）

**症状**
```
v6-failure-paths.test.ts:169  B1 prebuild 单失败 → completed+1failed → plan completed + 失败清单进会话
error: 会话应有失败清单，实际消息数=0
```

**证据 / 已做的排查**
- M5 交付时全量 backend 连跑两次各 1 红，唯一红恒为该用例；第三次全绿。
- 同一份代码：该文件单独跑 3/3 绿；10 份并发跑 10/10 绿；把 M5 改动 `git stash` 掉（agent-flow 回退 M4 态）后全量 2734/2734 绿。
- **与 M5 无代码路径耦合**（已证）：M5 唯一改点在 `executeAgentFlow` 的 `input.skillBatch && isRun1 && !input.skillTurnShared` 分支；而该用例**从不调用** `executeAgentFlow`（只用 `TestContext.initUser`，`TestContext.runAgentFlow` 未被调用；`orchestrator/planner-turn.ts` 头注释亦明示"直接调 streamText，不复用 chatStream/executeAgentFlow"）。

**根因（读码确认）**：`packages/backend/src/agents/prebuild-runner.ts:84-90` 的顺序是
`plans.setPrebuild(..., status:"completed")`（84-88）→ **然后** `followup.onDone()`（90，它才 `appendMessage` 写"预构建收尾"清单）。
测试 `v6-failure-paths.test.ts:164` 只等到 **plan 状态 = completed**，随即 `:167` 一次性读会话、`:169` 断言 —— 与 `:90` 的追加写构成天然竞态。

**建议修法（首选测试侧，零生产改动）**：把 `:167` 的一次性读改成**带超时的轮询**（如 5s 内每 50ms 读一次，直到出现 `预构建收尾` 且含 `1 页失败`；`B2` 用例同理，`:212` 附近）。
备选：让 `prebuild-runner` 把 followup 纳入可等待信号（runner 已有 `opts.onDone` 回调，可让测试 await）——但这要论证"plan 状态先于会话消息"不是契约（当前实现是有意相反顺序，改生产顺序需谨慎）。

**验收**：`node scripts/test.mjs backend` 连跑 ≥3 次全绿 + 该文件单跑 10 次全绿。

**红线**：断言语义（"必须出现失败清单"）**不许放宽/删除**；不许 skip、不许调并发参数掩盖。

参考：`plan/tmp/2026-09-15-m5-hot-reload.md` §5.2/§5.3（当时已写下同样指引）。

**完成（2026-09-15）**
- 修法落地（**测试侧，零生产改动**）：`v6-failure-paths.test.ts` 新增 `pollSessionText(probe, accept, {timeoutMs=5000, intervalMs=50})`，B1/B2 由「一次性读会话」改为「轮询到清单出现才断言」，失败时用最后观测到的消息数报告现场。
- 复现件：新增 `describe("O2: 会话失败清单的轮询读取")` —— ①消息晚 150ms 到达仍命中且 `reads ≥ 2`（旧的一次性读必然落空）。②清单不出现时轮询到超时才 `undefined`（断言语义不放宽）。
- 证据（时间顺序）：先加复现用例 → `pollSessionText is not defined` 红 → 实现后 2/2 绿；整文件 5/5 绿。
- 验收：见本文件收口时的 `node scripts/test.mjs backend` ×3 + 该文件 ×10 结果（写入提交记录）。

---

## O3（中）用户 Skill 根缺席时每 turn 一条 warn（日志噪音）

**症状**：DEV 每跑一个 turn，`data/logs/backend.log` 多一行
`{"msg":"agent-flow: skill file-source","message":"skill file-source: root missing or unreadable: …/data/{userId}/skills"}`。

**证据**：`packages/backend/src/agents/agent-flow.ts:543` 把 `registerFromDirectories` 的 `onWarn` 直通 `logWarn`；而用户根 `path.join(dataDir, userId, "skills")` 在绝大多数环境里**常态缺席**（M4 设计 §0 自己写了"子目录缺席是常态"）。

**建议修法**：在接线处的 `onWarn` 过滤掉 `root missing or unreadable` **且** 路径等于用户根的那一条（项目根缺席仍要报）；或复用 M5 的一次性 warn 模式（`watcher.ts` 的 `warnedDisabled`），但要注意语义是"每进程一次"还是"每 turn 一次"——建议每进程一次 + 首次带完整路径。
注意：`skipped` 结果里仍保留该条目（信息不丢，只是不刷日志）。

**验收**：连跑 3 个 turn，该 warn ≤ 1 条；registry 行为零变化（`manifest` 段字节不变 —— 用 M2 的 digest/装配金丝雀回归：`src/agents/skills/*.test.ts` + `guided-learning-hash.test.ts` 全绿即可）。

**完成（2026-09-15）**
- 实现：`file-source.ts` 新增导出 `createMissingRootWarnFilter(filteredRoot)`（只对被过滤根的 `root missing or unreadable` 放行首次，其它 warn 原样放行；`skipped` 结果不受影响）；`agent-flow.ts` 用模块级 `Map<root, filter>` 缓存 ⇒ **每进程每根一次**，项目根缺席不在过滤范围（照常每次报）。
- 单测：`file-source.test.ts` 新增 `describe("O3: createMissingRootWarnFilter")` 两条（首次放行/二次过滤/项目根照报/其它 warn 不受影响；+ 走真实 `registerFromDirectories` 验证 `skipped` 仍留缺席条目且只 1 条 warn）。
- 端到端回归：新增 `src/agents/skill-file-source-warn-noise.test.ts` —— 真实 `executeAgentFlow` 连跑 3 个 turn，断言该 warn **恰好 1 条**且首次带完整路径。
- 反向验证（mutation）：把接线处过滤器临时短路后跑该用例 → 红，报「实际 3 条」；恢复后绿。证明用例确实能抓住原 bug。
- 单测 18/18 绿；`tsc --noEmit` 0 error。

---

## O4（中，**已裁决：随包发布**）打包态项目 Skill 目录

**决策（2026-09-15，用户）**：项目 Skill（`packages/backend/skills/`）**随包发布**。本项从"待裁决"变为待实施，做法已定死如下。

**现状回顾**：`packages/backend/src/agents/agent-flow.ts:392 resolveProjectSkillsDir()` 的候选（按序取第一个**存在**的）：
1. `path.resolve(__dirname, "../../skills")` —— dev(tsx) = `packages/backend/skills`；tsc = 同左；**打包态 = `<app>/skills`（不存在）**
2. `path.resolve(__dirname, "skills")` —— **打包态 = `resources/backend/skills`**（`__dirname` 在打包态是 `resources/backend`，见 `guard-config.ts:186-190` 的同类注释）
两候选都不存在时返回首选 + 读取侧 fail-open（warn + 空集）。所以**生产代码零改动**：只要把 skills 放到 `resources/backend/skills`，候选 2 自然命中。

**实施（1 处配置 + 验证）**
1. `packages/electron/electron-builder.yml` 的 `extraResources` 追加（紧跟在 `- from: packages/backend/dist-bundle / to: backend` 那一块之后，语义同类：backend 运行时资产）：
   ```yaml
   # 项目 Skill 文件源（M4）：resolveProjectSkillsDir 的打包态候选 = resources/backend/skills
   # 注意：本项不是 node_modules 白名单，check-node-modules-consistency 不会（也不该）统计它
   - from: packages/backend/skills
     to: backend/skills
     filter:
       - "**/*"
       - "!**/.DS_Store"
   ```
2. `scripts/check-node-modules-consistency.mjs` **无需改动**：它只用正则 `^\s*-\s*from:\s*['"]?node_modules\/([^\s'"]+)` 统计 node_modules 条目（见该文件 236-238 行），新增条目天然被忽略、不会误报"dead weight"；仍建议跑一次确认（见验收）。
3. `packages/backend/scripts/build-bundle.ts` / backend esbuild **无需改动**（skills 是运行时读的资产，不进 bundle）；`tsc` 也不扫它（`include: ["src"]`）。

**验收（Windows 本机）**
```powershell
node scripts/check-node-modules-consistency.mjs        # 应仍 ALL CONSISTENT（新条目被忽略）
# 打包产物验证（会先删 dist-electron 从干净状态重打，约 8-10 分钟）
node scripts/packaged-e2e/run.mjs --build
# 打包后可肉眼确认资产落位：
Get-ChildItem dist-electron/win-unpacked/resources/backend/skills -Recurse -Filter SKILL.md
```
- 应看到 `resources/backend/skills/{batch,learning,recap}/SKILL.md` 三份；
- 打包 app 里发一条带 `skillBatch` 的普通对话，日志中**不应**再出现 `root missing or unreadable: …skills`（项目根那条）；
- `packaged-e2e` 6 个 UI 用例全过；macOS 侧等价验证用 `./scripts/verify-packaged-app.sh universal --build`。
- 注意：三份 fixture 与内置 TS 常量**逐字节相同**，所以打包态 manifest 行数与内容**不会变化**（走 M4 §9 的"同值幂等跳过"）——**"资产落位 + 无 root missing warn"就是验收依据**，不要指望 manifest 多出行。
- 若跑 `node scripts/test.mjs release`（~8-10min，含打包 + packaged-e2e）则更稳。

**红线**：`electron-builder.yml`、`check-node-modules-consistency.mjs`、`build-bundle.ts` 都在「打包相关文件清单」里 —— 改完必须跑打包验证（`packaged-e2e/run.mjs --build` 或 `test.mjs release`），并同步 `plan/` 归档说明。

**完成（2026-09-15）**
- `electron-builder.yml` 已按上面 yml 片段落地（紧跟 `dist-bundle → backend` 块之后），生产代码零改动。
- `node scripts/check-node-modules-consistency.mjs` → `ALL CONSISTENT: 0 errors, 0 warnings`（新条目按预期被忽略）。
- 干净重打包 + 打包态 E2E：`node scripts/packaged-e2e/run.mjs --build` → 摘要 **8/8 PASS / ALL PASSED**（6 个原 UI 用例 + batch/learning 两个 Skill 卡片用例）。（命令回显的 exit 1 是 `2>&1 | Select-Object` 把 stderr 合成 ErrorRecord 造成的假象，已用 `cmd /c "echo x 1>&2 & exit 0"` 同款管道复现证实；判据以 `ALL PASSED` 为准。）
- 资产落位：`dist-electron/win-unpacked/resources/backend/skills/{batch,learning,recap}/SKILL.md` 三份齐（4628/7286/1290 字节，与源 fixture 同尺寸）。

---

## O5（低，零 hash 风险）`assembly-hash.ts` 用裸 NUL 当分隔符 → git 判为二进制

**症状**：`packages/backend/src/agents/assembly-hash.ts` 被 git/编辑器判定为 binary（`git diff` 显示 binary，`read` 类工具拒绝按文本读）；review/blame 受阻。

**证据**：源文件里 3 个**裸 NUL 字节**（`0x00`），偏移 2332 / 2347 / 2742；位置在
```
return `${k}<NUL>${description}<NUL>${stableStringify(def?.parameters)}`;   // 工具行
return `${role}<NUL>${contentString(m?.content)}`;                          // 消息行
```

**建议修法（推荐，零行为变化）**：把源码里的裸 NUL 写成**转义序列** `\u0000`（或在模板字面量里用 `\0`），
运行期字符串完全相同 ⇒ `hashAssembly` 输出**逐位不变**，只是文件本身变回纯文本。可顺手加一行注释说明"NUL 作无歧义分隔符（不会出现在文本/JSON 里）"。
- 若坚持换分隔符（如 `\u0001`），**会改变此后新 trace 的 hash**（旧 trace 不变），M1 报表的跨日 prefixStable 对比会有一个断点——不建议。

**验收**：`node --import tsx --test src/agents/assembly-hash.test.ts` 全绿；`git diff` 正常显示文本；对同一输入跑 `hashAssembly` 前后三元组相同（可用 `node --import tsx -e` 小脚本或 M2 归档 §3.3 的对照表法）。

**注意**：改的是 M1 的产物（不属 M2–M6 范围），单独一个 commit，message 里写清"仅源码转义，运行期字节不变"。

**完成（2026-09-15）**
- 3 个裸 NUL（偏移 2332/2347/2742）在**字节层**替换为 `\u0000` 转义（Buffer 级替换，行尾不动）；文件 2964 → 2979 字节，`nuls=0`，`git diff` 恢复文本展示；补了分隔符注释（NUL 不可能出现在文本/JSON 里 ⇒ 无歧义；分隔符本身不许改，否则新 trace hash 与历史断档）。
- 金标测试：`assembly-hash.test.ts` 新增 `GOLDEN`（改前实测 `systemHash=082ad5a1…`、`toolsHash=78198f3d…`、`prefixHash=0e198e2c…`）—— 转义后**逐位不变**，等于把「只动源码、不动运行期字节」钉成断言；仍换分隔符即红。
- 纯文本测试（TDD 红→绿）：`it("O5: 源文件是纯文本——不得含裸 NUL 字节")` 先在原文件上失败（`not ok`），转义后 7/7 绿；`tsc --noEmit` 0 error。

---

## O6（低）M6 基线数字的失效条件与重算

**失效条件**：任何改动 run1 装配（提示词文字 / 工具集 / manifest 描述 / 激活协议）都会让 `plan/tmp/2026-09-15-m6-baseline.{md,json}` 里的数字变化（当前：OFF/ON 各 13 requests、cacheRead 52、input 130、hitRate 0.4、prefixStableRate 0.6944）。

**重算命令**
```powershell
cd packages/backend
$env:PATH = "C:\Users\HONOR\AppData\Local\nvm\v20.19.1;" + $env:PATH
$env:M6_WRITE_BASELINE = "1"; $env:M6_DATE = "YYYY-MM-DD"; $env:M6_COMMIT = (git rev-parse --short HEAD)
node --import tsx --test src/agents/skills/m6-infra-harness.test.ts
Remove-Item Env:M6_WRITE_BASELINE, Env:M6_DATE, Env:M6_COMMIT
```
（不加 `M6_WRITE_BASELINE` 时测试**不写仓库文件**，只跑断言 —— 所以 CI/日常跑测不会脏工作树。）
也可对任意目录重算：`node scripts/m6-baseline.mjs --off <tracesDir> --on <tracesDir> --out-dir plan/tmp`。

**本次结论（2026-09-15）**：**不重算**。本次改动均不触碰 run1 装配 —— O3 只改日志降噪（`skipped`/manifest 不变）、O2 只在测试侧、O4 只动打包资源、O5 运行期字符串逐位不变（有金标断言兜底）。基线 `plan/tmp/2026-09-15-m6-baseline.{md,json}` 继续有效；`m6-infra-harness.test.ts` 随全量 mock 门跑绿（见提交记录）。

---

## O7（记录，无需动作）

- **M5 `watcher.ts` 249 行**：设计写着"目标小于 200 行"（软目标）；多出的部分是设计明列的 API（probe 注入、三层降级、单例表、测试钩子）+ 项目规范要求的注释。若要压缩，删注释即可，不建议。
- **M4 的一处解释决定**：文件与内置三 Skill **同值**时按"幂等跳过"处理（不 `skipped`、不 warn），只有**异文案**才 `protected builtin skill` + warn —— 理由是 dev 项目根 fixture 与内置逐字节相同，按字面每 turn 刷 3 条无诊断价值的 warn（见 `plan/tmp/2026-09-15-m4-multiroot.md` §4-3）。若未来要求"任何同名内置都报警"，改这一处即可。
- **Smoke manifest 未纳入 M3–M6 新测试**：新用例默认落 Smoke Slow；`pre-commit` 覆盖它们，`smoke` 不覆盖。若希望它们进快速圈，改 `scripts/smoke.manifest.json`（注意 `validateManifest` 要求每条路径真实存在 + ≥20 条）。
- **M6 的 `only-cached` 默认 realMode** 与项目其它 real 用例的 `mixed-cache-test` 惯例不同（设计 §2 明文 + 哨兵不烧 token 的取舍）。

---

## O8（新发现，**记录待复现**）全量并发下 `batch-job-tools.test.ts` 的 unhandledRejection

本次做 O2 验收（`node scripts/test.mjs backend` 连跑 5 次）时**另外**撞到一次红，**不是** O2 那个用例：

```
not ok 97 - query_batch tool (D6)
  # Subtest: 命中成功：带 status 与计数
  failureType: 'unhandledRejection'
  error: 'TaskBatch 不存在: batch-69999_lysz9z（tasks/ 现存: <no-tasks-dir>）'
  stack: TaskBatchService.readBatch (task-batch-service.ts:121)
         ← orchestrator.ts:407 (withBatchWrite 内的迟到写回)
```

**判据（为什么先不动）**
- 与本次改动**无代码路径耦合**：5 个改动文件都不在 `start_batch → 后台跑 → 写回` 这条链上；该用例甚至不碰 `executeAgentFlow`。
- 单跑不可复现：`batch-job-tools.test.ts` 单文件连跑 **8/8 绿**；5 次全量里只红 1 次。
- **同类现象仓库内已有记录**：`plan/tmp/2026-09-09-validation-loop-log.md:136` 「`TaskBatch 不存在`（585s run，review finalize 写回时撞缺失）」——测试 `afterEach` 删 `data-test` 目录与后台 fire-and-forget 写回抢跑，属**测试设计**层面的既有竞态。
- 本文件铁律：「同一 flake 连续复现再动手」。单次出现 + 单跑 8/8 绿 ⇒ 只记录。

**若再次复现的建议修法（与 O2 同族）**：`命中成功` 用例 start_batch 后不等待后台批次收尾就退出，`afterEach` 删目录时后台仍在跑 ⇒ 在 `afterEach` 前等批次到终态（复用同文件既有 `pollToTerminal` 口径），或让 `withBatchWrite` 的迟到写回在批次缺失时 fail-open（warn 而非抛）。**注意**：后者是生产代码改动，需先论证「批次被删后迟到写回必须静默」是否契约。

---

## 附：现状自检（三条命令定成败）

```powershell
cd D:\work_dir\knowledge_map
git fetch origin; git log --oneline -7 origin/dev        # 应为 3fdbbe0(M6) → a256402(M5) → 683a6a2(M4) → 7cc9b80(M3) → …
git rev-list --left-right --count origin/dev...dev       # 应 0  0
node scripts/test.mjs smoke                              # 应 5 项全 PASS
```
