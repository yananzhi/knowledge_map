# LLM 配置导入/导出功能

## Context

用户需要在 LLM 配置管理中增加导入/导出功能：
- **导出**：已有 LLM 配置项可导出为配置文件
- **导入**：添加 LLM 配置时，可导入配置文件，导入后仅填入表单字段，不自动保存，用户可修改后再保存

## ⚠️ 安全设计：API Key 不导出

导出文件中 `api_key` 始终为空字符串。前端只有脱敏 Key，且导出明文 Key 是安全隐患。导入后用户需手动填写 API Key。

## 配置文件格式版本

使用独立的 `LLM_CONFIG_FILE_FORMAT_VERSION` 常量（初始为 1），独立于 app 版本。

## 改动清单

1. `packages/shared/src/schemas/config.ts` — 新增 `LLM_CONFIG_FILE_FORMAT_VERSION` + `LLMConfigFileSchema`
2. `packages/shared/src/schemas/config.test.ts` — 新增 schema 测试
3. `packages/frontend/src/components/SettingsPanel/SettingsPanel.tsx` — 导出按钮 + 导入按钮 + handlers + file input ref

## 验证

1. `npm run build` 全量编译
2. 手动验证导出/导入流程（含 API Key 安全检查）
3. 移动端适配检查
