# F06 ZIP 导入导出（多图）— 正交设计与用例矩阵

> 2026-12-08 · 对应 `plan/多知识地图/03-ZIP与跨图整理.md` F06。
> 基线：`dev@6aecc7f7`，smoke 317.6s 全绿（I03/I05 完成后）。

## 0. 范围

**交付**

1. 新导出排除个人学习记录：`wrongbook.json`、`quiz-evaluation.json`（`mastery.json` 原本就不进包）；聊天、密钥、Git 本就不进包。
2. 旧 V1/V2 包仍可读；导入时忽略个人记录，预览标出忽略数量。
3. 预览绑定：目标地图、父节点、ZIP 摘要、编号映射、包外引用、忽略项、operation ID + token。
4. 导入校验：token/digest/目标父节点状态；已完成重试返回原结果；失败回滚后可重试；目标归档拒绝。
5. 导入后写操作记录、结果 sidecar、目标图 Git 快照（或待补）。
6. 前端 ImportModal 显示目标地图/父节点/忽略项/包外引用，导入携带 operation ID + token。

**非目标**：跨图复制/移入（F07/F08）、ZIP 包格式版本升级（本次不修改 manifest 结构）。

## 1. 正交维度

### D1 导出过滤

| 维度 | 取值 |
|---|---|
| D1.1 范围 | 子树 / 整图 / 计划 / 计划含页面 |
| D1.2 个人记录 | 无 / 有 wrongbook / 有 quiz-evaluation / 两者都有 |
| D1.3 页面资源 | 有 HTML / 无 HTML / 软链接 keep/materialize/skeleton |

### D2 旧包导入

| 维度 | 取值 |
|---|---|
| D2.1 包版本 | V1 / V2 |
| D2.2 个人记录 | 无 / 有（应忽略并计数） |
| D2.3 包类型 | subtree / plan / plan-with-pages |
| D2.4 异常 | 坏 JSON / 未来格式 / 超大包 / 路径穿越 |

### D3 预览绑定

| 维度 | 取值 |
|---|---|
| D3.1 目标地图 | active / archived / 不存在 |
| D3.2 父节点 | root / 普通节点 / 软链接 / 不存在 |
| D3.3 摘要 | ZIP 未变 / ZIP 变化 / 父节点并发变化 / 地图并发变化 |
| D3.4 令牌 | 正确 / 错 token / 过期 / 缺 operation_id（旧客户端） |

### D4 导入结果

| 维度 | 取值 |
|---|---|
| D4.1 成功 | 子树 / 计划 / 计划含页面 |
| D4.2 幂等 | 已完成重试 / 同 operation 并发 / 失败后重试 |
| D4.3 失败 | Git 可用回滚 / Git 不可用降级 / 写入中途失败 |
| D4.4 快照 | recorded / pending / unavailable |

### D5 前端

| 维度 | 取值 |
|---|---|
| D5.1 展示 | 目标地图名 / 父节点 / 忽略个人记录 / 包外引用 |
| D5.2 交互 | 换父节点重预览 / 换地图关闭 / 失败重试 / 成功结果 |
| D5.3 兼容 | 旧响应无新字段（子树包零回归） |

## 2. 用例矩阵

### 2.1 `share-service-f06.test.ts`

1. 导出子树：包内无 `wrongbook.json` / `quiz-evaluation.json`，有 node.json + html。
2. 导出整图：同上，且所有顶层子树在 manifest.root_ids。
3. 导出计划含页面：页面节点不含个人记录。
4. 旧包（含 wrongbook/quiz-eval）预览：`ignored_personal_files`/`ignored_personal_entries` 正确。
5. 旧包导入：目标节点目录不落个人记录文件。
6. 旧包计划含页面导入：同上。
7. 包外引用扫描：relations/软链接/HTML 指向包外节点 → `external_refs` 去重。
8. 软链接三种导出模式不回归（keep/materialize/skeleton）。

### 2.2 `share-routes-f06.test.ts`

1. 预览（V1 显式地图地址）返回 `target_map_id/name`、`parent_id`、`package_digest`、`operation_id`、`preview_token`、忽略项。
2. 导入带正确 token/digest → 200；操作 completed；结果 sidecar 可读。
3. 已完成重试 → 返回同一结果，不重复新增节点。
4. 错 token → 404 PREVIEW_NOT_FOUND。
5. ZIP 变化但复用旧 preview → 409 PREVIEW_STALE。
6. 父节点在预览后变化 → 409 PREVIEW_STALE。
7. 目标地图归档 → 409 MAP_ARCHIVED。
8. 旧客户端不带 operation_id → 仍按旧路径导入（零回归）。
9. 导入失败（坏包/写失败）→ 操作回到 prepared 或 failed，Git 回滚后重试成功。
10. 计划包预览/导入带绑定字段。

### 2.3 `ImportModal.f06.test.tsx`

1. 预览响应含目标地图/忽略项/包外引用 → 文案展示。
2. 导入请求携带 operation_id + preview_token。
3. 换父节点触发重预览并更新 token。
4. 旧响应缺新字段 → 不渲染新块，零回归。
5. 导入失败停留预览并可重试。

## 3. 实施顺序

1. 先写 service 测试（导出过滤/旧包忽略/外部引用），红 → 改 `share-service.ts`。
2. 写路由测试（预览绑定/导入校验/幂等），红 → 扩展 `share.ts` + `preview-service.ts` 的 `createPreviewRecord`。
3. 写前端测试，红 → 改 `ImportModal.tsx` / `api/share.ts` / shared schema。
4. 登记 `f06` 组；跑 f06 + infra + smoke。
5. 隔离评审 + TDD 确认（同 I03/I05 流程）。

## 4. 验收

- 新导出 ZIP 不含个人记录；旧包导入不落个人记录。
- 预览后改 ZIP/父节点必须要求重预览；已完成重试不重复。
- 旧客户端无 operation_id 仍可导入。
- `f06` 组全绿；smoke 无新增失败。
