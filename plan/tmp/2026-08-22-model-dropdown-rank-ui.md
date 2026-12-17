# 模型选择下拉:自定义列表 UI(参考实现)+ 输入排序不过滤

日期:2026-08-22
范围:`packages/frontend/src/components/SettingsPanel/SettingsPanel.tsx`、`settings-helpers.ts` 及测试。
参考 UI:`D:\tmp\G2\result\OBELISK\extracted\workspace\project\knowledge_map\packages\frontend\src\components\SettingsPanel\SettingsPanel.tsx`(自定义 div 列表下拉)。

## 变更概述

1. **UI**:废弃原生 `<datalist id="model-suggestions">`,改为参考项目的自定义下拉列表框(输入行正下方、带边框、maxHeight 180 可滚动、行悬停浅蓝 #f0f7ff、点击回填并收起);"获取"按钮改为白底 + 蓝边 #4a90d9 + 蓝字(加载中灰态)。
2. **行为**:输入框输入时**不过滤**候选,而是按匹配档位把最优匹配排最前,全部候选保留。

## 正交维度

### A. 排序档位(rankModelsByQuery 纯函数,输入 query × 候选 id)

| 维度 | 说明 |
|---|---|
| A1 空查询 | 返回原顺序(不排序) |
| A2 完全相等 | 大小写不敏感,排最前(tier 0) |
| A3 前缀匹配 | id 以 query 开头(tier 1) |
| A4 分隔符边界匹配 | query 出现在 `- _ . / :` 等分隔符之后,如 "chat" ↔ "deepseek-chat"(tier 2) |
| A5 任意子串 | 其余 includes(tier 3) |
| A6 不匹配 | 保留在末尾,原相对顺序不变(tier 4)——核心需求:不允许消失 |
| A7 同档稳定 | 同 tier 内保持原相对顺序(显式下标 tiebreak,不依赖引擎 sort 稳定性) |
| A8 大小写 | 查询/候选均 toLowerCase 后比较 |
| A9 边界输入 | 空列表、单元素、全不匹配、query 仅空白字符(视同空查询) |
| A10 特殊字符 | query 含正则元字符(如 `gpt-4.1`)不得抛异常(不用 RegExp 字面拼接,或正确转义) |

### B. 下拉 UI 渲染

| 维度 | 说明 |
|---|---|
| B1 出现 | fetch 成功且 ≥1 个模型 → 输入行下方渲染 `data-testid="models-dropdown"` |
| B2 不出现 | 空列表/失败/未 fetch → 不渲染 |
| B3 外观 | 边框 #e0e0e0、圆角 4、maxHeight 180、overflowY auto、白底;行 padding 6px 10px、字号 13、行间 #f5f5f5 分隔线 |
| B4 交互 | 行悬停背景 #f0f7ff;点击 → 回填输入框 + 清空列表与消息(参考行为) |
| B5 长模型名 | 超长 id 不撑破布局(省略号 + title 提示完整名) |

### C. 按钮样式(获取)

| 维度 | 说明 |
|---|---|
| C1 常态 | 白底 + 1px #4a90d9 边框 + 蓝字,padding 6px 14px |
| C2 加载/禁用 | 灰态 #ccc/#666、cursor not-allowed;Base URL 为空仍禁用(现行为保留) |

### D. 状态生命周期(既有行为回归,不得破坏)

| 维度 | 说明 |
|---|---|
| D1 协议切换 | 清空下拉与消息 |
| D2 视图切换/进编辑/进新增 | 清空 |
| D3 导入配置文件 | 清空 |
| D4 在途竞态 | 协议切换后旧响应丢弃,不回填 |
| D5 重复点击 | ref 锁 + disabled,至多一次请求 |
| D6 手输保护 | fetch 成功不覆盖用户已输入的 model 值 |
| D7 空结果/失败 | 仅消息提示,输入框仍可手动输入 |

### E. 组合维度

| 维度 | 说明 |
|---|---|
| E1 fetch→输入→排序 | 获取成功后输入字母,下拉内全部候选仍在(DOM 数量不减),匹配项置顶 |
| E2 输入→点击行 | 回填输入框,下拉与消息清空
| E3 编辑模式 | configName(use_config_name)传递不受影响 |

## 测试选择(维度覆盖)

- A1–A10 → 新建 `settings-helpers.test.ts` 单测(纯函数,10+ 例含边界)。
- B1/B2/B4/D1–D7/E2/E3 → 改写 `SettingsPanel.model-list.test.tsx`(datalist 断言换成 models-dropdown;新增点击回填+收起、输入排序不过滤用例)。
- B3/B5/C1/C2 → 组件测试断言样式关键值 + 目测(dev server);jsdom 无法验证视觉,保留结构断言(行数、省略号样式由实现保证)。
- E1 → 组件测试:fetch 后输入 "b",断言选项数量不变且 "model-b" 置顶。

## 基线

2026-08-22 15:58 `npx vitest run src/components/SettingsPanel`:3 文件 28 测试全过(source map 警告为既有噪音)。
