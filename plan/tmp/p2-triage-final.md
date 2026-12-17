# P2 分诊与收尾（多知识地图 V1 后续工作）

日期：2026-12-09 · 基线 dev@8b5f3300 + 未提交改动（P0-1 → P1-3）
目标：对 04 §4 边界列 + 会话遗留逐项定处置（修 / 留 / 交用户），无悬而未决项。

## 本轮已关闭

| # | 事项 | 处置 |
|---|---|---|
| P2-1 | E02 管理弹窗归档后疑似不刷新 | **已证非 bug**：归档当前图后弹窗随 blocked 分支自动消失（探针：managerCount=0/blocked=1/状态 archived）。f03 注释与 04 E02 行已更正。 |
| P2-2 | E08 边界“后台任务阻塞未覆盖” | **已过时**：R04 已覆盖（BATCH_INTERSECT + e2e 提示链）。04 E08 行已更新。 |
| P2-10 | R02 进程级崩溃注入、真模型续写、预览内容比对 | **本轮已做**（新 P2-3e/3d/1）：SIGKILL 三断点进程测试 3/3（`transfer-release-process.test.ts`，途中修掉 applyEntry 续做真 bug）+ `mm-f08-recovery` 真机（录制一次过/回放 1/1）+ copy-undo 内容比对 7/7。 |
| P2-12 | 真实重启 harness | **本轮已做大半**（新 P2-3e）：真 SIGKILL + 全新实例恢复；journal 中段续做已覆盖。replay/SHA 对照基建仍无（如需跨版本对照再立项）。 |
| P2-13 | E03 第二入口、操作详情撤销按钮无 UI | **本轮已做**（新 P2-2a/b/c）：跨图粘贴/操作记录+预览撤销/已移入找回三入口落地，单测 112+ + e2e 4/4。 |

## 留作 backlog（有理由的 defer，不阻塞发布）

| # | 事项 | 去向与理由 |
|---|---|---|
| P2-3 | E02 active-LLM 中途切换跟随 | 需 turn 间改配置的新 harness；共享接线已由 mm-e02 证实，切换语义属配置中心行为，mock 可补。 |
| P2-4 | E02 焦点/缩放逐项 e2e | 与 tabs/选中/折叠同一套按图键机制（unit 覆盖键名）；e2e 交互（wheel/聚焦链）脆弱，ROI 低。 |
| P2-5 | E04 计划自动关联/混合错题/聊天旧地址 | **产品决策事项**：当前实现只随迁文件、不自动重连；改行为需设计先行，非测试可补。 |
| P2-6 | E05 撤销 UI 入口、单图 Git 回退冲突 UI | 服务级已覆盖；UI 入口待产品排期。 |
| P2-7 | E06 计划包/整图包 UI、损坏/未来版本/容量 e2e | mock 已覆盖；e2e 重复 ROI 低。 |
| P2-8 | E08 双窗口并发、前台入口状态、目标归档 | 需多客户端并发 harness；单线程覆盖已足发布。 |
| P2-9 | R01 各中断点真机复核 | mock 已覆盖确定性部分；真机复核需故障注入 harness（同 P2-12，本轮已有 SIGKILL harness 可复用，需排期）。 |
| P2-11 | R04 聊天 turn 发起、真实进程重启、自然完成路径 | live-only 成本；直调已覆盖同 machinery；进程重启已有 P2-3e harness（聊天 turn 发起仍缺）。 |

## 交用户（非 Agent 职责）

| # | 事项 | 说明 |
|---|---|---|
| U-1 | 主树提交与推送 | P0-1 → P1-3 累积改动含 shared（BATCH_INTERSECT）+ 9 个 test-real 录制 + 8 个 e2e spec + 种子/别名；按提交前强制规则走（rebase→smoke→amend→push）。 |
| U-2 | test-real 全回放 149 例 HeaderDrift | **基线先存**：orchestrator 提交 cda7489e 改了 batch Skill 描述，149 个旧 sidecar 未同步刷新（definition.ts 在 HEAD 即新文案，本轮未碰）。修复 = `npm run test:real:refresh`（0 token，需人审 diff），归原功能主；本轮 11 个新用例（10 录制 + R04-live）全过。 |
| U-2b | 全量回放非 0 token | mm-r04-batch-attr 系 live-only，每次全跑都打真实 LLM（设计如此）；其余回放 0 token。 |
| U-3 | DEV 后端已停 | Round 44 起即停（非本轮所致）；`scripts/start.sh` 重启。每次 e2e 均用 scoped 后端，未动 DEV。 |
| U-4 | doc 树推送 | 本轮起 04 等文档在 doc 树有 10+ 本地提交（未 push，自觉）。 |

## 全量回归（本轮末执行）

- `node scripts/test.mjs pre-commit`（全量 mock）：**全绿**（shared/backend 1772s/frontend/electron/audit/scripts，not-ok 0）。见 plan/tmp/final-precommit.log
- test-real 全回放（only-cached）：本轮 11/11 过；旧用例 149 失败系基线 sidecar 漂移（见 U-2）。见 plan/tmp/final-real-replay.log
- 结论：见 04 §5「P2 分诊与收尾」节。

## P2 清零轮回归（2026-12-09，本文件 P2-10/12/13 关单）

- `scripts/test-multi-map.mjs` f01–f08 + release：全绿。
- 前后端 tsc：全绿。
- `node scripts/test.mjs pre-commit`：backend 全绿（1874s）；frontend 首跑 2 例 ChatPanel 定时抖动、重跑全绿；其余全绿。
- e2e（8 多图 spec 除 perf）：21/21。f06 EBUSY 经 removeWithRetry（60s）修复。
- test-real：新增 mm-f08-recovery 录制+回放 1/1；全库沿用基线（149 归用户）。
- 结论：见 04 §5「P2 backlog 清零」节。
