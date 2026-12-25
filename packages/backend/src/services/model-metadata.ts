/**
 * 按模型 ID 从 models.dev 公共目录尽力匹配默认参数（上下文窗口 / 最大输出 / 图片输入）。
 *
 * 设计原则：
 * - 纯尽力而为：网络失败、格式异常、匹配不到都返回 null，不抛错、不影响调用方。
 * - 只返回元数据，不触碰用户 API Key；目录请求不带任何用户信息。
 * - 进程内缓存全量目录（解析后的索引），TTL 内不重复下载 7MB JSON；
 *   失败结果也缓存一小段时间，避免离线时每次编辑都重试。
 */
import { logWarn } from "./logger.js";

export interface ModelMetadata {
  context_window_tokens?: number;
  max_tokens?: number;
  vision?: boolean;
}

export interface ModelMetadataQuery {
  model: string;
  provider?: string;
  base_url?: string;
  protocol?: string;
}

export interface ModelMetadataDeps {
  fetchFn?: typeof fetch;
  now?: () => number;
}

export interface CatalogEntry {
  providerId: string;
  providerApiHost: string | null;
  modelKey: string;
  /** 归一化后的 model.id / canonical_model_id（完整值，不含 basename 展开）。 */
  ids: string[];
  metadata: ModelMetadata;
}

interface CatalogCache {
  entries: CatalogEntry[];
  fetchedAt: number;
}

const CATALOG_URL = "https://models.dev/api.json";
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const FAILURE_TTL_MS = 5 * 60 * 1000;
const FETCH_TIMEOUT_MS = 15_000;

let cache: CatalogCache | null = null;
let failureAt: number | null = null;
let inflight: Promise<CatalogCache | null> | null = null;

/** 测试用：清空模块级缓存。 */
export function resetModelMetadataCache(): void {
  cache = null;
  failureAt = null;
  inflight = null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function normalizeId(id: string): string {
  return id.trim().toLowerCase().replace(/^models\//, "");
}

function basename(id: string): string {
  const slash = id.lastIndexOf("/");
  return slash >= 0 ? id.slice(slash + 1) : id;
}

function parseMetadata(rawModel: Record<string, unknown>): ModelMetadata | undefined {
  const limit = asRecord(rawModel.limit);
  const context = positiveInt(limit?.context);
  let output = positiveInt(limit?.output);
  // models.dev 个别条目会把 output 填成等于甚至大于 context，直接落库会在保存校验时失败。
  if (context !== undefined && output !== undefined && output >= context) output = undefined;
  let vision: boolean | undefined;
  const modalities = asRecord(rawModel.modalities);
  if (Array.isArray(modalities?.input)) vision = modalities.input.includes("image");
  if (vision === undefined && typeof rawModel.attachment === "boolean") vision = rawModel.attachment;
  const metadata: ModelMetadata = {
    ...(context !== undefined ? { context_window_tokens: context } : {}),
    ...(output !== undefined ? { max_tokens: output } : {}),
    ...(vision !== undefined ? { vision } : {}),
  };
  return Object.keys(metadata).length > 0 ? metadata : undefined;
}

function parseProviderHost(rawProvider: Record<string, unknown>): string | null {
  if (typeof rawProvider.api !== "string") return null;
  try {
    return new URL(rawProvider.api).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** 把 models.dev 的 api.json 解析成扁平可搜索索引（纯函数，可单测）。 */
export function buildModelMetadataIndex(rawCatalog: unknown): CatalogEntry[] {
  const catalog = asRecord(rawCatalog);
  if (!catalog) return [];
  const entries: CatalogEntry[] = [];
  for (const [providerKey, rawProvider] of Object.entries(catalog)) {
    const provider = asRecord(rawProvider);
    if (!provider) continue;
    const providerId = (typeof provider.id === "string" && provider.id) || providerKey;
    const providerApiHost = parseProviderHost(provider);
    const models = asRecord(provider.models);
    if (!models) continue;
    for (const [modelKey, rawModel] of Object.entries(models)) {
      const model = asRecord(rawModel);
      if (!model) continue;
      const metadata = parseMetadata(model);
      if (!metadata) continue;
      const key = normalizeId(modelKey);
      if (!key) continue;
      const ids = new Set<string>();
      for (const raw of [model.id, model.canonical_model_id]) {
        if (typeof raw === "string") {
          const normalized = normalizeId(raw);
          if (normalized) ids.add(normalized);
        }
      }
      entries.push({
        providerId,
        providerApiHost,
        modelKey: key,
        ids: [...ids],
        metadata,
      });
    }
  }
  return entries;
}

function providerMatches(entry: CatalogEntry, query: ModelMetadataQuery): boolean {
  const provider = query.provider?.trim().toLowerCase();
  if (provider && entry.providerId.toLowerCase() === provider) return true;
  if (query.base_url) {
    try {
      const host = new URL(query.base_url).hostname.toLowerCase();
      if (entry.providerApiHost && host === entry.providerApiHost) return true;
    } catch {
      // base_url 未填完整时忽略。
    }
  }
  return false;
}

function sanitizeForProtocol(metadata: ModelMetadata, protocol: string | undefined): ModelMetadata {
  if (protocol !== "google") return metadata;
  if (metadata.max_tokens === undefined || metadata.max_tokens <= 65_536) return metadata;
  return { ...metadata, max_tokens: 65_536 };
}

/**
 * 在已解析的索引里按模型 ID 匹配。优先级：
 * 1. 先筛出 ID 有交集的候选（忽略大小写、models/ 前缀）；
 * 2. 有 provider / base_url 主机能对上的候选时只在这些候选里选；
 * 3. 按匹配强度打分：key 精确 > model.id/canonical 精确 > key 去 provider 前缀 > id 去前缀；
 * 4. 同分按 providerId/modelKey 排序，保证结果确定。
 */
export function matchModelMetadata(entries: CatalogEntry[], query: ModelMetadataQuery): ModelMetadata | null {
  const full = normalizeId(query.model);
  if (!full) return null;
  const base = basename(full);

  const score = (entry: CatalogEntry): number => {
    if (entry.modelKey === full) return 5;
    if (entry.ids.includes(full)) return 4;
    if (entry.modelKey === base || basename(entry.modelKey) === base) return 3;
    if (entry.ids.some(id => id === base || basename(id) === base)) return 2;
    return 0;
  };

  const candidates = entries
    .map(entry => ({ entry, score: score(entry) }))
    .filter(item => item.score > 0);
  if (candidates.length === 0) return null;
  const preferred = candidates.filter(item => providerMatches(item.entry, query));
  const pool = preferred.length > 0 ? preferred : candidates;
  pool.sort((a, b) => b.score - a.score
    || a.entry.providerId.localeCompare(b.entry.providerId)
    || a.entry.modelKey.localeCompare(b.entry.modelKey));
  return sanitizeForProtocol(pool[0].entry.metadata, query.protocol);
}

async function fetchCatalog(deps: ModelMetadataDeps): Promise<CatalogCache | null> {
  const now = deps.now ?? Date.now;
  if (cache && now() - cache.fetchedAt < CACHE_TTL_MS) return cache;
  if (failureAt !== null && now() - failureAt < FAILURE_TTL_MS) return null;
  if (inflight) return inflight;
  const fetchFn = deps.fetchFn ?? globalThis.fetch;
  inflight = (async () => {
    try {
      const res = await fetchFn(CATALOG_URL, {
        method: "GET",
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const raw: unknown = await res.json();
      const entries = buildModelMetadataIndex(raw);
      cache = { entries, fetchedAt: now() };
      failureAt = null;
      return cache;
    } catch (error) {
      failureAt = now();
      logWarn("model-metadata: models.dev catalog fetch failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

export async function lookupModelMetadata(
  query: ModelMetadataQuery,
  deps: ModelMetadataDeps = {},
): Promise<ModelMetadata | null> {
  if (!query.model.trim()) return null;
  try {
    const catalog = await fetchCatalog(deps);
    if (!catalog) return null;
    return matchModelMetadata(catalog.entries, query);
  } catch (error) {
    logWarn("model-metadata: lookup failed", {
      model: query.model,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
