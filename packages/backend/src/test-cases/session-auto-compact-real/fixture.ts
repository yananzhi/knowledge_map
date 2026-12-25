import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import fse from "fs-extra";
import { connectionModel, type ChatSession } from "@knowledge-world/shared";
import { upgradeConnectionConfig } from "../../services/migration/llm-connections.js";
import { ChatService } from "../../services/chat-service.js";
import { ConfigService } from "../../services/config-service.js";
import type { LLMConfig } from "../../services/llm/llm.js";

interface HistoryFixture { early: string; recent: string; background: string; question: string }
const fixtureDirectory = path.dirname(fileURLToPath(import.meta.url));
export const AUTO_COMPACT_USER = "autocompactreal";
export const AUTO_COMPACT_MODEL_NAME = "OpenCode Go deepseek";
export const AUTO_COMPACT_WINDOW = 220_000;
export const AUTO_COMPACT_OUTPUT = 4_096;

/** Read user settings without migration writes; never log the resulting object. */
export async function readAutoCompactRealConfig(): Promise<LLMConfig> {
  const dataRoot = path.join(process.env.APPDATA ?? path.join(os.homedir(), ".config"), "knowledge-world", "data");
  const candidates = process.env.KW_AUTO_COMPACT_CONFIG_SOURCE
    ? [process.env.KW_AUTO_COMPACT_CONFIG_SOURCE]
    : [path.join(dataRoot, "_knowledge-maps", "default", "settings", "config.json"), path.join(dataRoot, "default", "config.json")];
  for (const source of candidates) {
    if (!await fse.pathExists(source)) continue;
    const raw: Record<string, unknown> = await fse.readJson(source);
    const state = upgradeConnectionConfig(raw);
    const connection = Object.values(state.llms).find(item => item.name === AUTO_COMPACT_MODEL_NAME);
    const config = connection && connectionModel(connection);
    if (config?.api_key && !config.api_key.startsWith("****")) {
      return { ...config, api_key: config.api_key, context_window_tokens: AUTO_COMPACT_WINDOW, max_tokens: AUTO_COMPACT_OUTPUT };
    }
  }
  throw new Error("Automatic Compact acceptance requires a readable real OpenCode Go deepseek connection");
}

export async function readHistoryFixture(): Promise<HistoryFixture> {
  return fse.readJson(path.join(fixtureDirectory, "history.json"));
}

/** Writes only a caller-created isolated root; the artificial window tests local pressure. */
export async function seedAutoCompactHistory(dataDir: string, userId = AUTO_COMPACT_USER): Promise<ChatSession> {
  const service = new ChatService(dataDir);
  const fixture = await readHistoryFixture();
  const session = await service.createSession(userId, { title: "Automatic Compact real acceptance" });
  const padding = fixture.background.repeat(80);
  for (let turn = 0; turn < 4; turn++) {
    await service.appendMessage(userId, session.id, { role: "user", content: `${fixture.early}\n${padding}`, ts: new Date().toISOString() });
    await service.appendMessage(userId, session.id, { role: "assistant", content: `已记录第 ${turn + 1} 次旧背景。${padding}`, ts: new Date().toISOString(), status: "complete" });
  }
  for (let turn = 0; turn < 2; turn++) {
    await service.appendMessage(userId, session.id, { role: "user", content: fixture.recent, ts: new Date().toISOString() });
    await service.appendMessage(userId, session.id, { role: "assistant", content: `已记录。${fixture.recent}`, ts: new Date().toISOString(), status: "complete" });
  }
  const seeded = await service.readSession(userId, session.id);
  if (!seeded) throw new Error("Failed to seed isolated Compact session");
  return seeded;
}

export async function seedAutoCompactSettings(dataDir: string, userId = AUTO_COMPACT_USER): Promise<LLMConfig> {
  const config = await readAutoCompactRealConfig();
  const settings = new ConfigService(dataDir);
  const connectionId = await settings.addConnection(userId, {
    name: AUTO_COMPACT_MODEL_NAME, protocol: config.protocol, provider: config.provider,
    api_key: config.api_key, base_url: config.base_url, default_model: config.model,
    models: [{ model: config.model, max_tokens: config.max_tokens, context_window_tokens: config.context_window_tokens,
      thinking_mode: config.thinking_mode, thinking_effort: config.thinking_effort, proxy_url: config.proxy_url }],
  });
  await settings.setActiveConnection(userId, connectionId);
  await settings.acceptPrivacyPolicy(userId);
  await settings.updateLanguage(userId, "zh-CN");
  await settings.updateAutoCompactionEnabled(userId, false);
  return config;
}
