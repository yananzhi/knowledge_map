/**
 * llm-profile.ts — real 用例的「LLM 档案」选择（多模型对比用）。
 *
 * 背景：test-config.json 原本只有一份 `real_llm`，一次只能跑一个模型，
 * 而"两档模型各跑一遍同样的用例"需要同用例两套录制且互不覆盖。引入
 * `TEST_REAL_LLM_PROFILE=<name>` 后：
 *   ① LLM 配置从 `test-config.json` 的 `llm_profiles[<name>]` 取（不再用 real_llm）；
 *   ② 录制文件名带档案后缀 `recorded-responses.<name>.json`，两个模型互不覆盖；
 *   ③ **不设该环境变量时行为与旧版逐字节一致**（用 real_llm + recorded-responses.json）。
 */

/** 选择 LLM 档案的环境变量名。 */
export const LLM_PROFILE_ENV = "TEST_REAL_LLM_PROFILE";

/**
 * 当前生效的档案名；未设置返回 null。
 * 只保留 `[A-Za-z0-9._-]`（档案名会拼进文件名，防路径穿越）。
 */
export function getActiveLlmProfile(): string | null {
  const raw = process.env[LLM_PROFILE_ENV]?.trim();
  if (!raw) return null;
  const safe = raw.replace(/[^A-Za-z0-9._-]/g, "");
  return safe.length > 0 ? safe : null;
}

/**
 * 按当前档案从 `llm_profiles` 里取配置。
 * - 未设档案 → 返回 null（调用方回落到 `real_llm`，保持旧行为）
 * - 设了但配置里没有 → 抛错（不静默跑错模型）
 */
export function pickLlmProfile<T>(
  profiles: Record<string, T> | undefined,
): { name: string; config: T } | null {
  const name = getActiveLlmProfile();
  if (!name) return null;
  const config = profiles?.[name];
  if (config === undefined) {
    const available = Object.keys(profiles ?? {}).join(", ") || "（无）";
    throw new Error(
      `${LLM_PROFILE_ENV}=${name} 在 test-config.json 的 llm_profiles 中不存在；可用档案：${available}`,
    );
  }
  return { name, config };
}
