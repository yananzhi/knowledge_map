# 正交场景设计：长程进度面板下沉 + 设置页长程开关

> dev-with-tdd-review Step 2 产物。日期 2026-07-31。
> 关联计划：`.claude_proxy/plans/merry-sniffing-wilkes.md`

## 任务拆解

- **子任务 A**：BatchProgressPanel 从 Layout 下沉进 ChatPanel，进行中钉顶 / 结束入历史（总结后端已落库）。
- **子任务 B**：设置页加"长程模式"开关（batch_mode），顺手修 content_gen 整体替换重置 bug（补传 batch_mode + self_check_mode）。

---

## 子任务 A 正交维度

### 维度轴

| 轴 | 取值 |
|---|---|
| D1 布局端 | desktop / mobile |
| D2 batchProgress 值 | null / 非 null(running) / 非 null(done 终态 completed·failed·interrupted) |
| D3 渲染位置 | 钉顶在滚动容器外部（flexShrink:0） |
| D4 unmount 恢复 | 桌面↔移动切换时 batchProgress 经 _remountCache 恢复 |
| D5 SSE 事件流 | batch_start / subtask_start / subtask_end / batch_review / batch_done 各更新钉顶 |
| D6 清空时机 | 新 send 时 handleSendWithMessage 清空 → 钉顶消失 |
| D7 prop 链路 | onBatchProgressChange 删除后无残留引用、无 TS 报错 |
| D8 钉顶与滚动 | allMessages 变化触发 scrollIntoView 不推走钉顶（钉顶在滚动容器外）|

### 独立路径（每路径≥1 用例）

1. **D1×D2 null**：batchProgress=null 时 ChatPanel 不渲染 BatchProgressPanel（desktop+mobile 各一）
2. **D1×D2 非 null running**：SSE batch_start+subtask_start 后钉顶显示任务树（desktop+mobile 各一）
3. **D2 done 终态**：batch_done 后钉顶显示 completed/failed/interrupted 徽章（终态各一，验 BatchProgressPanel 已有逻辑接上）
4. **D4 unmount 恢复**：batchProgress 非 null 时切桌面↔移动，钉顶 state 不丢（_remountCache）
5. **D5 事件累积**：连续 batch_start→subtask_start→subtask_end→batch_done，钉顶逐步更新（reduce 链路）
6. **D6 清空**：done 后用户发新消息，handleSendWithMessage 清 batchProgress，钉顶消失
7. **D7 prop 删除**：ChatPanel 不再有 onBatchProgressChange prop，DesktopLayout/MobileLayout 不再传，无残留
8. **D8 滚动不冲突**：钉顶在滚动容器外部，allMessages 增长触发 scrollIntoView 不影响钉顶可见性

### 高风险边界（必覆盖）

- **空/初始态**：首次进入 chat（batchProgress 从 null），钉顶不渲染
- **异常路径**：batch_done 早于 batch_start 到达（reducer 防御已有，验钉顶仍正确）
- **幂等**：同 SSE 事件重复到达，钉顶状态不乱
- **清空时机**：done 后保留终态直到下次 send（不是 done 立即清）

---

## 子任务 B 正交维度

### 维度轴

| 轴 | 取值 |
|---|---|
| E1 开关值 | true / false / 旧 config 无此字段(zod default false) |
| E2 保存生效 | 设置页改 batch_mode → config.json 落盘 → 后端 resolveBatchMode 读到 |
| E3 重置 bug 修复 | 改 intro_mode/review_mode/page_gen_style 时不重置 batch_mode + self_check_mode |
| E4 UI 渲染 | 开关两按钮"关闭/开启"选中态（同 review_animation_mode 风格）|
| E5 i18n | zh-CN / zh-TW / en-US 三语言 label/hint |
| E6 self_check_mode 状态 | 现有 loadConfig 未读 self_check_mode，补传时需有值（加 state + loadConfig 读）|

### 独立路径

1. **E1+E2 开关开**：设 batch_mode=true → 保存 → config.json 含 batch_mode:true
2. **E1+E2 开关关**：设 false → 保存 → config.json 含 batch_mode:false
3. **E1 旧 config 兼容**：config 无 batch_mode 字段 → loadConfig 读到默认 false → 开关显示"关闭"
4. **E3 不重置**：改 intro_mode 后重新 loadConfig，batch_mode 和 self_check_mode 保持原值不被 default 重置
5. **E4 选中态**：batch_mode=true 时"开启"按钮高亮，false 时"关闭"高亮
6. **E5 三语言**：三语言文件都有 batchMode/batchModeOn/batchModeOff/batchModeHint key
7. **E6 self_check_mode 补齐**：loadConfig 读 self_check_mode（默认 auto），所有 handler 补传它

### 高风险边界

- **整体替换陷阱**：updateContentGen 后端整体替换 content_gen，任何 handler 漏传字段 → default 重置（这是 bug 根源，E3 直接覆盖）
- **旧 config 兼容**：zod default 已兜底，验读旧 config 不崩
- **边界值**：batch_mode 布尔，无中间态

---

## 用例数预估（参考，非硬指标）

- 子任务 A：8 路径 + 边界，约 12-15 用例
- 子任务 B：7 路径 + 边界，约 8-10 用例
- 不为凑数加冗余；维度覆盖是硬门。

---

## Step 5 隔离子 agent TDD Code Review 结论（13 怀疑点）

**真 bug 已修（2）**：
- **Bug 1**：切换会话后 batchProgress 钉顶残留。`loadSession`/`handleNewSession`/`handleDeleteSession` 三处清了 allMessages 没清 batchProgress/batchProgressRef → 补 `batchProgressRef.current = null; setBatchProgress(null);`。回归测试 `ChatPanel.session-clear.test.tsx`（2 用例）。
- **Bug 2**：`activeSessionIdRef` useEffect 同步竞态导致 batch 事件偶发丢弃（flaky 测试根因）。在所有 `setActiveSessionId` 点同步 `activeSessionIdRef.current = sid`，不依赖 useEffect 时序。

**非 bug 转回归用例（2）**：
- 旧 config 完全无 content_gen 字段 → `?.` + `??` 兜底正确（加到 SettingsPanel.batch-mode.test）。
- handleSetBatchMode 快速连点闭包陈旧 → 用参数 mode 非 state，不受影响。

**文档漂移已修（1）**：BatchProgressPanel.tsx 顶部注释更新（原写"Layout 持有"已不成立）。

**还需关注（不修）**：批次进行中 desktop/mobile 切换 remount 会丢钉顶进度（SSE 期间断连，polling 不重建 batch state）。固有限制，总结消息已落 session。详见 memory `batch-remount-progress-loss.md`。

**验证**：frontend vitest 48 文件 630 passed / 2 skipped（5 次全绿，flaky 已修）。
