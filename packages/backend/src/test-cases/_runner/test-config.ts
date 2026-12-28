import fse from "fs-extra";
import path from "node:path";
import { getDirname } from "./path-helpers.js";
import { pickLlmProfile } from "./llm-profile.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface RealLLMDirect {
  protocol: "openai" | "openai-responses" | "anthropic";
  provider: string;
  model: string;
  api_key: string;
  base_url: string;
  proxy_url?: string;
  max_tokens?: number;
  openai_store?: boolean;
}

export interface TestConfig {
  real_llm: RealLLMDirect | "env_default";
  /**
   * 命名 LLM 档案（多模型对比用）：`TEST_REAL_LLM_PROFILE=<name>` 时按此表选配置，
   * 缺省（不设该环境变量）仍走 `real_llm`，旧行为不变。见 llm-profile.ts。
   */
  llm_profiles?: Record<string, RealLLMDirect>;
  data_dir: string;
}

/**
 * 解析"当前生效"的真实 LLM 配置：档案优先，其次 real_llm。
 * 返回 profile=null 表示走旧路径（real_llm / env_default），调用方据此决定是否报错。
 */
export function resolveActiveRealLLM(
  cfg: TestConfig | null,
): { model: RealLLMDirect | null; profile: string | null } {
  if (!cfg) return { model: null, profile: null };
  const picked = pickLlmProfile(cfg.llm_profiles);
  if (picked) return { model: picked.config, profile: picked.name };
  return { model: typeof cfg.real_llm === "object" ? cfg.real_llm : null, profile: null };
}

// ---------------------------------------------------------------------------
// loadTestConfig
// ---------------------------------------------------------------------------

const CONFIG_PATH = path.join(
  getDirname(import.meta.url),
  "..",
  "test-config.json",
);

export async function loadTestConfig(): Promise<TestConfig | null> {
  const configPath = getTestConfigPath();
  const exists = await fse.pathExists(configPath);
  if (!exists) return null;
  try {
    const data = await fse.readJson(configPath);
    return {
      real_llm: data.real_llm ?? "env_default",
      llm_profiles:
        data.llm_profiles && typeof data.llm_profiles === "object"
          ? (data.llm_profiles as Record<string, RealLLMDirect>)
          : undefined,
      data_dir: data.data_dir ?? "./data-test",
    };
  } catch {
    return null;
  }
}

export function getTestConfigPath(): string {
  return process.env.TEST_REAL_CONFIG_PATH ? path.resolve(process.env.TEST_REAL_CONFIG_PATH) : CONFIG_PATH;
}
