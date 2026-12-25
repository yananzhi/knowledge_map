import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";
import { configRoutes } from "./config.js";
import { ConfigService } from "../services/config-service.js";
import { resolveDataSpace, resolveLayout } from "../services/knowledge-maps/paths.js";

async function fixture(run: (app: FastifyInstance, root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "kw-auto-compaction-config-"));
  const app = Fastify();
  app.decorate("dataRoot", root);
  await app.register(configRoutes);
  try {
    await run(app, root);
  } finally {
    await app.close();
  }
}

test("legacy language PUT preserves an enabled automatic compaction setting", () => fixture(async (app, root) => {
  const config = new ConfigService(root);
  await config.updateAutoCompactionEnabled("alice", true);
  const response = await app.inject({ method: "PUT", url: "/api/config/alice", payload: { language: "en-US" } });
  assert.equal(response.statusCode, 200);
  const saved = await config.readConnections("alice");
  assert.equal(saved.language, "en-US");
  assert.equal(saved.auto_compaction_enabled, true);
}));

test("PATCH enables and disables the shared setting without changing connections or credentials", () => fixture(async (app, root) => {
  const space = resolveDataSpace(resolveLayout(root), "alice");
  await mkdir(space.spaceRoot, { recursive: true });
  await writeFile(space.catalogPath, "{}");
  const config = new ConfigService(space.spaceRoot);
  const id = await config.addConnection("settings", {
    name: "Saved", protocol: "openai", provider: "custom", base_url: "https://example.test/v1",
    api_key: "original-secret", default_model: "small", models: [{ model: "small", max_tokens: 1024 }],
  });
  await config.updateLanguage("settings", "zh-TW");
  const before = await config.readConnections("settings");
  for (const enabled of [true, false]) {
    const response = await app.inject({ method: "PATCH", url: "/api/config/alice/auto-compaction", payload: { enabled } });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(await config.readConnections("settings"), { ...before, auto_compaction_enabled: enabled });
    const readResponse = await app.inject({ method: "GET", url: "/api/config/alice" });
    assert.equal(readResponse.json<{ auto_compaction_enabled: boolean }>().auto_compaction_enabled, enabled);
  }
  assert.equal((await config.readConnections("settings")).llms[id].api_key, "original-secret");
}));

test("PATCH rejects missing or non-boolean enabled values without writing", () => fixture(async (app, root) => {
  const config = new ConfigService(root);
  await config.updateAutoCompactionEnabled("alice", true);
  const file = join(root, "alice", "config.json");
  const before = await readFile(file, "utf8");
  for (const payload of [{}, { enabled: "false" }, { enabled: null }, { enabled: 1 }]) {
    const response = await app.inject({ method: "PATCH", url: "/api/config/alice/auto-compaction", payload });
    assert.equal(response.statusCode, 400);
    assert.equal(await readFile(file, "utf8"), before);
  }
}));
