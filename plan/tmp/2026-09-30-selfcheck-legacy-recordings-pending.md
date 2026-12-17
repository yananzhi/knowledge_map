# 备忘：自检工具集下放后的 legacy real 录制待收口（用户选 C，暂欠）

日期：2026-09-30　决策：暂不收口（用户 2026-09-30 亲选 C），下次动工具集时一起收。

## 背景

- L3 自检工具下放：主聊天轮 run1 +4 件（`selfcheck_run/archive_page/adopt_page/backfill_binding`，
  `agent-flow.ts` 第 19 参 `isRun1 ? {} : undefined`）。
- `test-cases/_runner/run-case.ts` 的 `computeCurrentHeader` 已同步传入第 19 参（"生产 run1 同源"不断叉）；
  `guided-learning-hash.test.ts` 的 run1 基线已重锚（`379447f7…` → `d8632095…`，run2 不动）；
  M9 金丝雀已重 bake（run1 toolsHash `8f92d59b` → `3b58de89`，run2/system 全未动）；
  M9-9 计数 20 → 24。
- `test:real:refresh`（2026-09-30，84 文件，约 5 小时）结论：88/97 pass；已迁移的 4 个用例
  hash + sidecar 已同步（含 24 件工具）。

## 现状（欠账）

约 60 个**未迁移**（老 `runRealCase` 写法）的 real 用例：refresh 按设计不写盘 ⇒ 它们的旧 hash
从此对不上新基线。后果：

- `test:real`（mixed）：这些用例不再回放，改走**真机**（慢、烧 token、抖）。
- `test:real:only-cached`：这些用例直接 **skip**（套件被掏空）。
- mock 套件不受影响（3486/3486 全绿与此无关）。

## 收口选项（下次动手时二选一）

- **A. 全量真机重录**（B3 同款 `test:real:record`，数小时 + 真实 API 开销）：
  顺带修掉 refresh 中暴露的 stale 录制（见下）。
- **B. 批量迁移到 `runRealCaseAndSaveOnPass` 再 refresh**（0 token，纯机械改 ~60 文件，
  断言搬进回调，可逐个验证）：恢复回放，不烧 API；但 stale 内容修不好（仍需重录）。

## refresh 中暴露的先存问题（非本次回归，供重录时 triage）

| 用例 | 现象 | 定性 |
|---|---|---|
| 21-learn-fractions-quiz | 录制止于"分数测验出错"，无 html 调用 | stale 录制（与本次无关，内容上就不可能过） |
| 27-relate-nodes | 录制 0 工具调用，全是文本 | stale 录制（同上，确定性复现） |
| 72-sequence-limit-fidelity | 录制无 quiz-evaluation 调用 | stale 录制（quiz B3 改槽位后遗） |
| 19-learn-tenses | 主轮回放 + 真实子调用 263s 无产出 | 真实子调用层抖动（与本次无关） |
| skill-author R1/R3 | 真 LLM 15min 超时未收敛（R2 同套件通过） | 真 LLM 抖动 |
| V5c-prebuild | batch 6ok/1fail | 真机页生成抖动 |

判定依据：全程 grep 确认 84 个 real 用例**零次**调用自检工具（无干扰）；run2/batch 工具集 hash 在
金丝雀里逐项未动；21/27/72 的录制内容在任何代码版本下都不可能满足当前断言。

## 另记（2026-09-30 顺手）

- 同分支他人提交 `50ffcc7` 加了 `dependency-graph-service`（import `yaml`），但 node_modules
  没同步 ⇒ 后端全量套件 1 红（`ERR_MODULE_NOT_FOUND`，与本目标无关）。已跑
  `npm install --workspace @knowledge-world/backend` 补齐（lockfile 零改动），该文件 8/8 全绿。
- dev 夹具保留：`packages/backend/data/default/nodes/intro/orphan-probe.html`（gitignored），
  A4 报归档类 warn；`node.json` 未动；修盘快照落在 `data/default/.git`（per-user 仓，与项目仓隔离）。
