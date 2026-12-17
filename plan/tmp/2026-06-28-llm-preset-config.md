# LLM 预设配置快速创建功能

## Context

当前"添加 LLM 配置"流程是完全空白表单，用户需要自己填写 protocol、provider、model、base URL、API Key 所有字段。对普通用户门槛很高——他们可能不知道什么是 protocol、base URL 该填什么。

目标：实现方案 C（预设选择器 + 空状态引导），让用户只需选择服务商 + 填 API Key 即可完成配置。

## 预设数据（来自导出文件 + 说明文档）

| 预设 | protocol | provider | model | base_url | max_tokens | API Key 获取 URL |
|------|----------|----------|-------|----------|------------|------------------|
| DeepSeek | openai | deepseek | deepseek-v4-pro | https://api.deepseek.com | — | https://platform.deepseek.com |
| 火山方舟 | anthropic | fangzhou | glm-5.2 | https://ark.cn-beijing.volces.com/api/coding | — | https://volcengine.com/L/fKUMsM0kWyg/ |
| 讯飞 | anthropic | xunfei | astron-code-latest | https://maas-coding-api.cn-huabei-1.xf-yun.com/anthropic | 100000 | https://maas.xfyun.cn/packageSubscription?inviteCode=MAAS-8CBAE665 |
| 火狸 | anthropic | 火狸 | GLM-5.1 | https://www.huolilink.com | 100000 | https://www.huolilink.com/i/E974F2 |

## 改动清单

### 1. 新建预设数据文件

**文件**：`packages/frontend/src/data/llm-presets.ts`

```typescript
export interface LLMPreset {
  id: string;
  name: string;           // 默认配置名
  description: string;    // 一句话描述
  icon: string;           // emoji
  apiKeyHint: string;     // API Key 获取提示文字
  apiKeyUrl: string;      // API Key 获取链接
  config: {
    protocol: "openai" | "anthropic";
    provider: string;
    model: string;
    base_url: string;
    max_tokens?: number;
  };
}

export const LLM_PRESETS: LLMPreset[] = [ ... 4个预设 ... ];
```

硬编码 4 个预设，不需要后端 API，不需要用户自定义扩展。

### 2. 修改 SettingsPanel.tsx

**文件**：`packages/frontend/src/components/SettingsPanel/SettingsPanel.tsx`

改动点：

1. **ViewState 增加 `"preset-select"`**：`"list" | "edit" | "add" | "preset-select"`

2. **空状态引导**（`entries.length === 0` 时）：
   - 替换当前的"⚠️ 未配置 LLM"警告
   - 直接展示预设卡片列表 + "自定义配置"选项
   - 点击预设卡片 → 填入表单 → 进入 add 视图，焦点跳到 API Key 输入框
   - 点击"自定义配置" → 进入 add 视图（空表单，当前行为）

3. **"添加 LLM 配置"按钮**（已有配置时）：
   - 点击后进入 `preset-select` 视图（而非直接空表单）
   - preset-select 视图展示预设卡片 + "自定义配置"选项
   - 选择后进入 add 视图

4. **预设选择视图 UI**：
   - 标题："选择 LLM 服务商"
   - 每个预设一张卡片：icon + name + description
   - 底部"✏️ 自定义配置"选项
   - 卡片点击后：预填表单字段 → 切到 add 视图 → API Key 输入框获焦

5. **add 视图增加 API Key 获取提示**：
   - 当表单是从预设填入时，在 API Key 输入框下方显示提示文字 + 链接
   - 例如："在 platform.deepseek.com 获取 API Key"（链接可点击跳转）

6. **enterAdd() 修改**：
   - 不再直接进入 add 视图
   - 改为进入 preset-select 视图
   - 保留 `enterAddCustom()` 方法用于"自定义配置"路径

7. **新增 `enterAddFromPreset(preset: LLMPreset)` 方法**：
   - 填入 preset 的所有字段到表单 state
   - apiKey 留空
   - 切到 add 视图
   - 用 `useRef` + `setTimeout` 让 API Key 输入框获焦

### 3. 不需要改动的部分

- **后端**：无需改动，预设只是前端预填表单
- **Schema**：无需改动，LLMConfigSchema 字段不变
- **API**：无需改动，保存逻辑不变
- **导入功能**：保留现有 .kw-llm.json 导入功能不变

## 关键文件

| 文件 | 改动类型 |
|------|----------|
| `packages/frontend/src/data/llm-presets.ts` | 新建 |
| `packages/frontend/src/components/SettingsPanel/SettingsPanel.tsx` | 修改 |

## 验证步骤

1. `npm run build` 全量编译通过
2. 手动验证：
   - 空状态（无 LLM 配置）→ 设置面板展示预设卡片
   - 点击预设卡片 → 表单预填正确 → API Key 输入框获焦
   - 填入 API Key → 保存成功 → 配置出现在列表
   - 已有配置时 → 点击"添加" → 展示预设选择 → 选择后预填
   - 点击"自定义配置" → 空表单（和之前一样）
   - API Key 获取链接可点击跳转
3. 移动端 + 桌面端两端 UI 均正常（SettingsPanel 是共用组件，两端共用）
