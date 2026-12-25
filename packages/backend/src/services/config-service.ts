import path from "node:path";
import { randomUUID } from "node:crypto";
import fse from "fs-extra";
import {
  connectionModel, ContentGenConfigSchema, CURRENT_CONFIG_VERSION, LlmConnectionSchema,
  UserConnectionConfigSchema, type ContentGenConfig, type LLMConfig, type LlmConnection,
  type UserConfig, type UserConnectionConfig,
} from "@knowledge-world/shared";
import { atomicRename } from "./concurrency/atomic-rename.js";
import { WriteLock } from "./concurrency/write-lock.js";
import {
  isLegacyConnectionSettings, legacyConnection, legacyConnectionSettings, upgradeConnectionConfig,
} from "./migration/llm-connections.js";

const settingsLock = new WriteLock();

export class LlmSettingsError extends Error {
  constructor(readonly code: "not-found" | "duplicate-name" | "missing-api-key" | "legacy-write" | "migration-failed", message: string) {
    super(message);
  }
}

function savedKey(key: string | undefined): string | undefined {
  return key?.trim() && !key.startsWith("****") ? key : undefined;
}

function findId(state: UserConnectionConfig, name: string): string | undefined {
  return Object.keys(state.llms).find(id => state.llms[id].name === name);
}

function assertAvailableName(state: UserConnectionConfig, name: string, except?: string): void {
  const id = findId(state, name);
  if (id && id !== except) throw new LlmSettingsError("duplicate-name", "An LLM configuration with this name already exists");
}

function requireConnection(state: UserConnectionConfig, id: string): LlmConnection {
  if (!Object.hasOwn(state.llms, id)) throw new LlmSettingsError("not-found", "LLM configuration not found");
  return state.llms[id];
}

export class ConfigService {
  constructor(private readonly dataDir: string) {}

  private configPath(userId: string): string {
    return path.resolve(this.dataDir, userId, "config.json");
  }

  private async readFile(file: string): Promise<Record<string, unknown> | undefined> {
    try {
      const raw: unknown = await fse.readJson(file);
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error("Settings must contain a JSON object");
      }
      return Object.fromEntries(Object.entries(raw));
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
      throw error;
    }
  }

  private async writeFile(file: string, state: UserConnectionConfig): Promise<void> {
    const parsed = UserConnectionConfigSchema.parse(state);
    await fse.ensureDir(path.dirname(file));
    const tmp = file + "." + randomUUID() + ".tmp";
    try {
      await fse.writeJson(tmp, parsed, { spaces: 2, mode: 0o600 });
      await atomicRename(tmp, file);
    } finally {
      await fse.remove(tmp).catch(() => undefined);
    }
  }

  async readConnections(userId: string): Promise<UserConnectionConfig> {
    return (await this.readConnectionSettings(userId)).state;
  }

  async readConnectionSettings(userId: string): Promise<{
    state: UserConnectionConfig;
    migration_error?: "validation" | "write";
  }> {
    const file = this.configPath(userId);
    const raw = await this.readFile(file);
    if (raw === undefined || raw._version === CURRENT_CONFIG_VERSION) return { state: upgradeConnectionConfig(raw ?? {}) };
    return settingsLock.withWriteLock(file, async () => {
      const latest = await this.readFile(file);
      if (latest === undefined || !isLegacyConnectionSettings(latest)) return { state: upgradeConnectionConfig(latest ?? {}) };
      let upgraded: UserConnectionConfig;
      try {
        upgraded = upgradeConnectionConfig(latest);
      } catch {
        return { state: legacyConnectionSettings(latest), migration_error: "validation" };
      }
      try {
        await this.writeFile(file, upgraded);
      } catch {
        return { state: legacyConnectionSettings(latest), migration_error: "write" };
      }
      return { state: upgraded };
    });
  }

  private async mutate<T>(userId: string, callback: (state: UserConnectionConfig) => T): Promise<T> {
    const file = this.configPath(userId);
    return settingsLock.withWriteLock(file, async () => {
      const raw = (await this.readFile(file)) ?? {};
      let state: UserConnectionConfig;
      try {
        state = upgradeConnectionConfig(raw);
      } catch (cause) {
        if (!isLegacyConnectionSettings(raw)) throw cause;
        throw new LlmSettingsError("migration-failed", "Settings could not be upgraded and are read-only");
      }
      const result = callback(state);
      await this.writeFile(file, state);
      return result;
    });
  }

  async readConfig(userId: string): Promise<UserConfig> {
    const state = await this.readConnections(userId);
    const llms = Object.fromEntries(Object.values(state.llms).flatMap(connection => {
      const config = connectionModel(connection);
      return config ? [[connection.name, config]] : [];
    }));
    const active = state.active_llm && Object.hasOwn(state.llms, state.active_llm) ? state.llms[state.active_llm] : undefined;
    const vision = state.content_gen?.visual_review_model;
    return {
      ...state, llms, active_llm: active?.name,
      content_gen: state.content_gen && {
        ...state.content_gen,
        ...(vision ? { visual_review_llm: state.llms[vision.config_id]?.name ?? vision.config_id } : {}),
      },
    };
  }

  async readRawConfig(userId: string): Promise<Record<string, unknown>> {
    if (!await fse.pathExists(this.configPath(userId))) return {};
    return this.readConfig(userId);
  }

  /** Older internal consumers write this projection only to seed a new settings file. */
  async writeConfig(userId: string, config: UserConfig): Promise<void> {
    await this.mutate(userId, state => {
      state.language = config.language;
      state.privacyPolicyAccepted = config.privacyPolicyAccepted;
      if (config.auto_compaction_enabled !== undefined) state.auto_compaction_enabled = config.auto_compaction_enabled;
      if (config.content_gen !== undefined) state.content_gen = config.content_gen;
      if (config.llms && Object.keys(state.llms).length === 0) {
        const seed = upgradeConnectionConfig({ ...config, _version: 15 });
        state.llms = seed.llms;
        state.active_llm = seed.active_llm;
        state.content_gen = seed.content_gen;
      }
    });
  }

  async updateLanguage(userId: string, language: UserConfig["language"]): Promise<void> {
    await this.mutate(userId, state => { state.language = language; });
  }

  async updateAutoCompactionEnabled(userId: string, enabled: boolean): Promise<void> {
    await this.mutate(userId, state => { state.auto_compaction_enabled = enabled; });
  }

  async getEffectiveLLMConfig(userId: string): Promise<LLMConfig> {
    const state = await this.readConnections(userId);
    const active = state.active_llm && Object.hasOwn(state.llms, state.active_llm) ? state.llms[state.active_llm] : undefined;
    const model = active && connectionModel(active);
    return model ? { ...model, api_key: model.api_key ?? "" } : {
      protocol: "openai", provider: "", model: "", api_key: "", base_url: "",
    };
  }

  private add(state: UserConnectionConfig, input: unknown, requireKey = true): string {
    const connection = LlmConnectionSchema.parse(input);
    assertAvailableName(state, connection.name);
    if (requireKey && !savedKey(connection.api_key)) throw new LlmSettingsError("missing-api-key", "API Key is required");
    const id = randomUUID();
    state.llms[id] = connection;
    if (Object.keys(state.llms).length === 1 && !state.active_llm) state.active_llm = id;
    return id;
  }

  async addConnection(userId: string, input: unknown): Promise<string> {
    return this.mutate(userId, state => this.add(state, input));
  }

  async copyConnection(userId: string, sourceId: string, name: string): Promise<string> {
    return this.mutate(userId, state => this.add(state, { ...requireConnection(state, sourceId), name }));
  }

  private update(state: UserConnectionConfig, id: string, input: unknown): void {
    const existing = requireConnection(state, id);
    const next = LlmConnectionSchema.parse(input);
    assertAvailableName(state, next.name, id);
    state.llms[id] = { ...next, api_key: savedKey(next.api_key) ?? existing.api_key };
  }

  async updateConnection(userId: string, id: string, input: unknown): Promise<void> {
    await this.mutate(userId, state => this.update(state, id, input));
  }

  private delete(state: UserConnectionConfig, id: string): void {
    requireConnection(state, id);
    delete state.llms[id];
    if (state.active_llm === id) {
      const keys = Object.keys(state.llms);
      state.active_llm = keys.length === 1 ? keys[0] : undefined;
    }
  }

  async deleteConnection(userId: string, id: string): Promise<void> {
    await this.mutate(userId, state => this.delete(state, id));
  }

  async setActiveConnection(userId: string, id: string | null): Promise<void> {
    await this.mutate(userId, state => {
      if (id !== null) requireConnection(state, id);
      state.active_llm = id ?? undefined;
    });
  }

  async addLLMConfig(userId: string, name: string, config: LLMConfig): Promise<void> {
    await this.mutate(userId, state => this.add(state, legacyConnection(name, config), false));
  }

  async updateLLMConfig(userId: string, name: string, config: LLMConfig, newName?: string): Promise<void> {
    await this.mutate(userId, state => {
      const id = findId(state, name);
      if (!id) throw new LlmSettingsError("not-found", "LLM configuration not found");
      if (state.llms[id].models.length > 1) {
        throw new LlmSettingsError("legacy-write", "Refresh the app before editing this configuration");
      }
      this.update(state, id, legacyConnection(newName ?? name, config));
    });
  }

  async deleteLLMConfig(userId: string, name: string): Promise<void> {
    await this.mutate(userId, state => {
      const id = findId(state, name);
      if (!id) throw new LlmSettingsError("not-found", "LLM configuration not found");
      this.delete(state, id);
    });
  }

  async setActiveLLM(userId: string, name: string | null): Promise<void> {
    await this.mutate(userId, state => {
      const id = name === null ? undefined : findId(state, name);
      if (name !== null && !id) throw new LlmSettingsError("not-found", "LLM configuration not found");
      state.active_llm = id;
    });
  }

  async updateContentGen(userId: string, contentGen: ContentGenConfig, clearVisionModel = false): Promise<void> {
    const parsed = ContentGenConfigSchema.safeParse(contentGen);
    if (!parsed.success) {
      throw new Error(`Invalid content_gen config: ${parsed.error.issues.map(issue => issue.path.join(".") + ": " + issue.message).join("; ")}`);
    }
    await this.mutate(userId, state => {
      const next = parsed.data;
      const previous = state.content_gen;
      if (!clearVisionModel && !next.visual_review_model && !next.visual_review_llm && previous?.visual_review_model) {
        next.visual_review_model = previous.visual_review_model;
      }
      state.content_gen = next;
    });
  }

  async acceptPrivacyPolicy(userId: string): Promise<void> {
    await this.mutate(userId, state => { state.privacyPolicyAccepted = true; });
  }
}
