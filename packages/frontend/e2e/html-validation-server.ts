// Isolated real-backend fixture for html-validation-playwright.config.ts.
// Uses the same test-config.json / TEST_REAL_CONFIG_PATH as backend real tests.
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

process.env.AUTH_USERNAME = "";
process.env.AUTH_PASSWORD = "";
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const dataDir = path.join(repo, "data/logs/html-validation-fix", `ui-isolated-${Date.now()}`);
process.env.DATA_DIR = dataDir;

const { TestContext } = await import("../../backend/src/agents/test-context.js");
const { ConfigService } = await import("../../backend/src/services/config-service.js");
const { createApp } = await import("../../backend/src/app.js");
const { runStartupMaintenance } = await import("../../backend/src/services/knowledge-maps/startup-maintenance.js");
const { startConcurrencyRuntime } = await import("../../backend/src/services/concurrency/startup.js");
const { loadTestConfig, resolveActiveRealLLM } = await import("../../backend/src/test-cases/_runner/test-config.js");
const { default: fastifyStatic } = await import("@fastify/static");
const real = resolveActiveRealLLM(await loadTestConfig()).model;
if (!real) throw new Error("Configure a real LLM in test-config.json or TEST_REAL_CONFIG_PATH");
const fixture = JSON.parse(await fs.readFile(path.join(repo, "packages/backend/src/test-cases/html-validation-repair/case.json"), "utf8")).initial_data[1];
const ctx = new TestContext(dataDir);
const configs = new ConfigService(dataDir);
for (const user of ["e2ehtmlpc", "e2ehtmlmobile"]) {
  await ctx.initUser(user, [{ id: "physics", label: "物理" }]);
  await ctx.mapService.addNode(user, "physics", { id: fixture.id, label: fixture.label, parent: "physics", children: [], relations: [], level: "general", tags: [], node_type: "page:intro" });
  await ctx.mapService.addHtmlFile(user, fixture.id, `${fixture.id}.html`, fixture.html);
  await configs.addLLMConfig(user, "validation-real", real);
  await configs.setActiveLLM(user, "validation-real");
  const current = await configs.readConfig(user);
  await configs.writeConfig(user, { ...current, privacyPolicyAccepted: true, content_gen: {
    ...current.content_gen, intro_generation_mode: "single-file", review_animation_mode: "always", visual_review_mode: "auto",
  } });
}
await startConcurrencyRuntime(dataDir);
await runStartupMaintenance(dataDir);
const app = await createApp({ dataDir });
const frontend = path.join(repo, "packages/frontend/dist");
await app.register(fastifyStatic, { root: frontend, prefix: "/", wildcard: false });
const index = await fs.readFile(path.join(frontend, "index.html"), "utf8");
app.setNotFoundHandler((request, reply) => request.method === "GET" && !request.url.startsWith("/api")
  ? reply.type("text/html").send(index) : reply.code(404).send({ error: "Not found" }));
await app.listen({ host: "127.0.0.1", port: Number(process.env.KW_HTML_VALIDATION_UI_PORT ?? 7517) });
process.once("SIGTERM", () => { void app.close().then(() => process.exit(0)); });
process.once("SIGINT", () => { void app.close().then(() => process.exit(0)); });
