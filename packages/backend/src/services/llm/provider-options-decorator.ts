import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
} from "@ai-sdk/provider";

/**
 * LanguageModelV3 装饰器：每次 doStream / doGenerate 调用时向 options.providerOptions
 * 注入指定的 provider 选项（如 openai.store=false），使 createModel 唯一入口处的配置
 * 对所有 streamText 调用点（主聊天/子 agent/planner/guidance/test-llm）统一生效。
 *
 * 合并语义（补缺不抢权）：
 * - options.providerOptions 缺失 → 创建仅含注入项的新对象
 * - 已有其他协议 key（如 anthropic.thinking）→ 浅合并保留
 * - 目标协议 key 下已有同名字段 → 不覆盖（调用点的显式设置优先）
 *
 * 不可变：不 mutate 调用方的 options 与 providerOptions 对象。
 */

/** 装饰器实例标记字段，测试与接线断言用。 */
export const KW_PROVIDER_OPTIONS_BRAND = "__kwProviderOptionsInjected" as const;

type ProviderOptionsMap = NonNullable<LanguageModelV3CallOptions["providerOptions"]>;

export function injectProviderOptions(
  inner: LanguageModelV3,
  inject: { [provider: string]: Record<string, unknown> },
): LanguageModelV3 {
  const mergeProviderOptions = (existing: ProviderOptionsMap | undefined): ProviderOptionsMap => {
    const base: Record<string, Record<string, unknown>> = {};
    if (existing) {
      for (const [key, value] of Object.entries(existing)) {
        base[key] = value;
      }
    }
    for (const [provider, fields] of Object.entries(inject)) {
      const current = base[provider];
      // 该 provider 下无已有选项 → 整体注入；已有 → 只补缺失字段，不覆盖显式设置
      if (current === undefined) {
        base[provider] = fields;
      } else {
        const merged: Record<string, unknown> = { ...fields };
        for (const [field, value] of Object.entries(current)) {
          merged[field] = value;
        }
        base[provider] = merged;
      }
    }
    return base as ProviderOptionsMap;
  };

  const withInjected = (options: LanguageModelV3CallOptions): LanguageModelV3CallOptions => ({
    ...options,
    providerOptions: mergeProviderOptions(options.providerOptions),
  });

  const decorated = {
    // 显式逐项透传而非 {...inner} spread：SDK model 的部分接口字段（如 provider）
    // 不是实例自有可枚举属性，spread 会静默丢失。逐项透传同时让 TS 校验接口完整性。
    specificationVersion: inner.specificationVersion,
    provider: inner.provider,
    modelId: inner.modelId,
    supportedUrls: inner.supportedUrls,
    doGenerate: (options: LanguageModelV3CallOptions) => inner.doGenerate(withInjected(options)),
    doStream: (options: LanguageModelV3CallOptions) => inner.doStream(withInjected(options)),
  } satisfies LanguageModelV3;
  // brand 挂在 satisfies 之后：LanguageModelV3 无此字段，字面量内联会触发 excess property check
  return Object.assign(decorated, { [KW_PROVIDER_OPTIONS_BRAND]: true as const });
}
