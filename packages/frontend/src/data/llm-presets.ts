/**
 * LLM preset configurations for quick setup.
 *
 * Each preset pre-fills all fields except API Key, so users only need to
 * select a provider and paste their key. Hardcoded — no backend API or
 * user customization needed.
 */

export interface LLMPreset {
  id: string;
  configName: string;     // Default config name (used as storage key, non-translated)
  nameKey: string;        // i18n key for display name
  descriptionKey: string; // i18n key for one-line description
  icon: string;           // Emoji icon
  apiKeyHintKey: string;  // i18n key for API Key acquisition hint text
  apiKeyUrl: string;      // API Key acquisition link
  modelHintKey?: string;  // i18n key for hint below Model input
  config: {
    protocol: "openai" | "openai-responses" | "anthropic" | "google";
    provider: string;
    model: string;
    base_url: string;
    max_tokens?: number;
    proxy_url?: string;
  };
}

export const LLM_PRESETS: LLMPreset[] = [
  {
    id: "deepseek",
    configName: "DeepSeek",
    nameKey: "llmPresets.deepseek.name",
    descriptionKey: "llmPresets.deepseek.description",
    icon: "🤖",
    apiKeyHintKey: "llmPresets.deepseek.apiKeyHint",
    apiKeyUrl: "https://platform.deepseek.com",
    config: {
      protocol: "openai",
      provider: "deepseek",
      model: "deepseek-v4-pro",
      base_url: "https://api.deepseek.com",
    },
  },
  {
    id: "fangzhou",
    configName: "Fangzhou",
    nameKey: "llmPresets.fangzhou.name",
    descriptionKey: "llmPresets.fangzhou.description",
    icon: "🌋",
    apiKeyHintKey: "llmPresets.fangzhou.apiKeyHint",
    apiKeyUrl: "https://volcengine.com/L/fKUMsM0kWyg/",
    config: {
      protocol: "anthropic",
      provider: "fangzhou",
      model: "glm-5.2",
      base_url: "https://ark.cn-beijing.volces.com/api/coding",
    },
  },
  {
    id: "opencode-go",
    configName: "OpenCode Go",
    nameKey: "llmPresets.opencode-go.name",
    descriptionKey: "llmPresets.opencode-go.description",
    icon: "⚡",
    apiKeyHintKey: "llmPresets.opencode-go.apiKeyHint",
    apiKeyUrl: "https://opencode.ai/go?ref=YZTBRADXNY",
    modelHintKey: "llmPresets.opencode-go.modelHint",
    config: {
      protocol: "openai",
      provider: "opencode-go",
      model: "ox-alpha-free",
      base_url: "https://opencode.ai/zen/go/v1",
      max_tokens: 30000,
    },
  },
  {
    id: "command-go",
    configName: "Command Go",
    nameKey: "llmPresets.command-go.name",
    descriptionKey: "llmPresets.command-go.description",
    icon: "🚀",
    apiKeyHintKey: "llmPresets.command-go.apiKeyHint",
    apiKeyUrl: "https://commandcode.ai/docs/plans/goat",
    config: {
      protocol: "openai",
      provider: "command-go",
      model: "",
      base_url: "https://api.commandcode.ai/provider/v1",
    },
  },
  {
    id: "gemini",
    configName: "Gemini",
    nameKey: "llmPresets.gemini.name",
    descriptionKey: "llmPresets.gemini.description",
    icon: "✨",
    apiKeyHintKey: "llmPresets.gemini.apiKeyHint",
    apiKeyUrl: "https://aistudio.google.com/app/apikey",
    modelHintKey: "llmPresets.gemini.modelHint",
    config: {
      protocol: "google",
      provider: "google",
      model: "gemini-3.5-flash",
      base_url: "https://generativelanguage.googleapis.com",
      max_tokens: 100000,
    },
  },
];

/** Lookup table for provider IDs to their i18n display name keys */
export const PROVIDER_NAME_KEYS: Record<string, string> = {
  deepseek: "llmPresets.deepseek.name",
  fangzhou: "llmPresets.fangzhou.name",
  "opencode-go": "llmPresets.opencode-go.name",
  "command-go": "llmPresets.command-go.name",
  google: "llmPresets.gemini.name",
};
