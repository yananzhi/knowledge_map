/**
 * basic.spec.mjs — Packaged-app E2E: boot + settings + history.
 *
 * Each test = fresh app session. The step() helper lingers (keeps the app
 * visible) for a few seconds after each step so you can see the result, then
 * cleans up. Use --interactive to pause until Enter instead.
 */
import { expect, freshSession, step, SHOTS, BASE_DATA } from "./test-harness.mjs";
import fs from "node:fs";
import path from "node:path";

export async function runSpec() {
  console.log("\n=== packaged-app: basic (boot / settings / history) ===");

  await step("app boots and renders the knowledge map SVG", async () => {
    const s = await freshSession("boot");
    await expect(s.page.locator("svg").first()).toBeVisible({ timeout: 15000 });
    await expect(s.page.locator('[data-node-id="root"]')).toBeVisible({ timeout: 10000 });
    await s.page.screenshot({ path: path.join(SHOTS, "basic-boot.png") });
    return s;
  });

  await step("open settings panel shows LLM 配置", async () => {
    const s = await freshSession("settings");
    const [configResponse] = await Promise.all([
      s.page.waitForResponse(response => response.request().method() === "GET"
        && new URL(response.url()).pathname === "/api/config/default"),
      s.page.getByRole("button", { name: "设置", exact: true }).click({ timeout: 10000 }),
    ]);
    expect(configResponse.status()).toBe(200);
    const drawer = s.page.getByTestId("settings-drawer");
    const connections = drawer.getByRole("region", { name: "LLM 配置", exact: true });
    await expect(connections.getByRole("button", { name: "添加 LLM 配置", exact: true })).toBeVisible({ timeout: 10000 });
    await s.page.screenshot({ path: path.join(SHOTS, "basic-settings.png") });
    return s;
  });

  await step("open history panel shows history UI", async () => {
    const s = await freshSession("history");
    await s.page.click('button[title="历史管理"]', { timeout: 10000 });
    // Wait for the history API call (confirms the panel actually opened + fetched)
    await s.page.waitForResponse((r) => r.url().includes("/api/history/"), { timeout: 10000 }).catch(() => {});
    await s.page.waitForTimeout(1000);
    await s.page.screenshot({ path: path.join(SHOTS, "basic-history.png") });
    const bodyText = await s.page.evaluate(() => document.body.innerText);
    if (!/历史|版本|回退|操作记录/.test(bodyText)) {
      throw new Error("history panel did not show expected text (历史/版本/回退)");
    }
    return s;
  });

  // 打包版默认带 DEBUG_TOKEN（packages/electron/src/debug-token.ts）：用户不配 .env
  // 也能从侧边栏 /debug 入口打开 Debug 页。这里验两条路：
  //   1) 显式环境变量注入（harness 默认 packaged-e2e-debug）能一路传到后端；
  //   2) 不注入任何 token 时，应用自己生成 32 位 hex 并落盘到 userData，且后端口径一致。
  await step("debug token: injected env token reaches the backend", async () => {
    const s = await freshSession("debug-token-env");
    const probe = await s.page.evaluate(async () => {
      const body = await fetch("http://localhost:3001/api/debug-token").then((r) => r.json());
      if (!body?.token) return { token: null, status: 0 };
      const res = await fetch(`http://localhost:3001/api/debug/process?token=${encodeURIComponent(body.token)}`);
      return { token: body.token, status: res.status };
    });
    if (probe.token !== "packaged-e2e-debug") throw new Error(`unexpected debug token: ${String(probe.token)}`);
    if (probe.status !== 200) throw new Error(`debug API rejected the injected token (status ${probe.status})`);
    return s;
  });

  await step("debug token: default build generates and persists its own", async () => {
    const sessionName = "debug-token-generated";
    const s = await freshSession(sessionName, { debugTokenEnv: null });
    const tokenFile = path.join(BASE_DATA, sessionName, "userData", "debug-token.txt");
    const persisted = fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, "utf8").trim() : "";
    if (!/^[0-9a-f]{32}$/.test(persisted)) {
      throw new Error(`userData/debug-token.txt missing or not 32-hex (got "${persisted}")`);
    }
    const probe = await s.page.evaluate(async () => {
      const body = await fetch("http://localhost:3001/api/debug-token").then((r) => r.json());
      if (!body?.token) return { token: null, status: 0 };
      const res = await fetch(`http://localhost:3001/api/debug/process?token=${encodeURIComponent(body.token)}`);
      return { token: body.token, status: res.status };
    });
    if (probe.token !== persisted) throw new Error("in-app /api/debug-token differs from the persisted token file");
    if (probe.status !== 200) throw new Error(`debug API rejected the generated token (status ${probe.status})`);
    return s;
  });
}
