# 多知识地图 V1 · 无头测试清单（P0/P1/P2）

> 生成时间：2026-12-09。基线：`dev` @ `9ee93e59`（已部署 `D:/kw_install`）。
> 目标：在当前构建上用纯无头浏览器（headless Chromium）把多图功能扫一遍。
> spec 均自带隔离后端（独立 DATA_DIR + 端口），不污染 DEV 数据与已部署环境。

## P0：主链路（不通过就没法用）

| # | 功能 | 对应 | 现有覆盖 | 结果 |
|---|---|---|---|---|
| P0-1 | 老数据兼容：V0 启动迁移 → 默认进原图 → 旧页可看、零丢失 | F01/E01/R01 | release 旅程第 1–2 步 | ✅ PASS |
| P0-2 | 建图/切图：新建 B、选择器切换、前进后退、各图状态隔离 | F02/E02 | f02-navigation 3 例 | ✅ PASS 3/3 |
| P0-3 | 跨图复制：A 节点 → B 独立副本，A 字节不变 | F07/E03 | transfer E03 + release | ✅ PASS |
| P0-4 | 跨图移入：A 节点 → B，源摘除、学习记录随迁 | F08/E04 | transfer E04 + release | ✅ PASS |
| P0-5 | 导出/导入：A 导出 ZIP → B 导入，个人记录不进包 | F06/E06 | f06-zip 2 例 + release | ✅ PASS（1 flaky→修→4/4，见 BUG-1） |
| P0-6 | 撤销：copy-undo 删副本、move-undo 原样恢复 | F08/E05 | transfer E05 + release | ✅ PASS |
| P0-7 | 隔离铁律：A/B 同名节点读写互不串 | R03 | 后端 6/6 + 各 spec 顺带断言 | ✅ PASS |
| P0-8 | 组合旅程：升级→建图→复制→ZIP→移入→撤销→归档全链 | release | release spec 10 步 | ✅ PASS |

## P1：重要功能（坏了不堵主链路）

| # | 功能 | 对应 | 现有覆盖 | 结果 |
|---|---|---|---|---|
| P1-1 | 归档/恢复：恢复入口、归档图写入 409、末图保护 | F03/E02 | f03-archive 2 例 | ✅ PASS 2/2 |
| P1-2 | 独立历史：A/B 提交互不可见、跨图读提交失败 | F04 | 后端单测 + 本次活体探针 | ✅ PASS（探针：提交互斥、跨读404、自读200） |
| P1-3 | 旧目录接入：预览 → 接入为副本，源只读 | F05/E07 | f05 + e07-desktop 3 例 | ✅ PASS 3/3 |
| P1-4 | 跨图粘贴：复制/剪切 → 切图 → 粘贴走预览 | P2-2a | p22-entries 2 例 | ✅ PASS 2/2 |
| P1-5 | 操作记录：列表 → 详情 → 预览撤销 → 确认撤销 | P2-2b | p22-entries 1 例 | ✅ PASS |
| P1-6 | 已移入找回：旧地址 → "已移入 X" → 打开目标 | P2-2c | p22-entries 1 例 | ✅ PASS |
| P1-7 | 预览过期：目标变化后 409 + 重新预览 | E08 | transfer E08 | ✅ PASS |
| P1-8 | 后台任务阻塞：相交移入被拦，停止后重预览 | R04 | transfer R04 | ✅ PASS |
| P1-9 | 手机布局：切图/新建/跨图入口 | E02/E03-mobile | f02 + transfer 各 1 例 | ✅ PASS |

## P2：优化/建议（体验与边界）

| # | 功能 | 说明 | 结果 |
|---|---|---|---|
| P2-1 | 大图性能基线 | 2000+ 节点打开/切换耗时，只记录不设门禁（E09 harness） | ✅ PASS（open 3571ms / switch 1908ms / 停轮询aReq=0；绝对值随机器状态浮动，非门禁） |
| P2-2 | 异常包友好报错 | 损坏/未来版本/超容量 ZIP 报错文案 | ➖ mock 覆盖，无 UI 探针（P2，投入产出比不足，未做） |
| P2-3 | 三语文案缺失检查 | transfer/操作记录新 key 中英日无缺失 | ✅ PASS（多图 key 全齐；另有 5 个 learningPlans 缺失系 2026-09-07 既有缺口，非多图域） |
| P2-4 | 预览 TTL 清理 | prepared 残留自动清理（后端行为） | ➖ 后端单测 6 例覆盖（P2-3a），本次未另做活体探针 |
| P2-5 | 打包态 Electron 专项 | packaged-e2e，发版前再跑 | 跳过（非本次范围） |

## 最小用例复现原则（本次执行约定）

扫出 bug 后按 L1→L4 逐级下沉，低层能红就停：L1 单元（vitest/node:test mock）
→ L2 集成（真服务+临时盘）→ L3 e2e（仅浏览器独有问题）→ L4 真机（仅真 LLM 行为）。
修完复现用例变绿并保留为回归。

## 执行记录

- 2026-12-09 11:12–11:20：8 spec 共 21 用例，20 通过 + 1 flaky（E06 V1 旧包，prepare 报
  `migrated:false/layout:v0` 但内嵌 completed；重试后过）。后端 3001（tsx watch）+ 前端
  vite 均由测试自动拉起，跑完已回收，端口已确认释放。
- 2026-12-09 11:20–11:30：flaky 根因定位 + L2 下沉复现 + 修复 + 变绿（见 BUG-1）。
- f06 重跑 `--repeat-each=2`：4/4 通过。f01 组回归：20/20。
- E09 harness：2 passed（2.5m），JSON 见 `plan/tmp/perf-e09-1796786563541.json`。
- P1-2 活体探针：A/B 提交互斥、跨图读 404、自读 200。探针用户已清理。
- P2-3：en 783 keys，中英/中繁缺 5 个（learningPlans.*，blame 系 2026-09-07 既有缺口）。

## BUG-1：迁移把无清单的脏空间目录误判为并发迁移（已修）

- 现象：`POST /maps/migration/retry` 返回 `migrated:false, layout:v0`，内嵌 migration 却是
  completed（陈旧记录）。e2e 误报 flaky。
- 根因链（后端日志实证）：用例 1 的 ZIP 导入确认请求（req-ac，1493ms）在用例 1 结束后仍在
  执行 → 用例 2 的 resetUser 删掉 V1 空间 → 滞后请求的快照降级捕获用 ensureDir 重建了
  `spaceRoot/operations/`（无 catalog.json；git ENOENT 系 cwd 被删的连带现象）→ 用例 2 的迁移
  在 `layout-migration.ts:491` 见空间目录存在即判"已被其它进程迁移"，丢弃暂存并返回陈旧状态。
- 定级：产品健壮性 bug（L2 可确定性复现），非单纯用例问题。已完成的迁移必随原子发布带上
  清单，无清单的空间目录只可能是脏数据。
- 修复：`migrateUserLayout` 发布前改为"有空间目录 + 有清单才采纳并发结果；无清单则清掉脏
  目录继续本次发布"。同进程仍由 `withUserMigrationLock` 串行；真实跨进程并发（带清单的原子
  发布）行为不变。
- 回归：`layout-migration.test.ts` 新增 1 例（红→绿），文件 11/11；f01 组 20/20；f06 spec 4/4。
- 未改动：f06 两用例仍共用一用户（产品修复后该 flaky 触发类已消除；分用户是可选加固，未做）。
