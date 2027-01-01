import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { connect, type Socket } from "node:net";
import { expect, test } from "@playwright/test";
import { connectionModel, connectionProxyUrl, type LlmConnection } from "@knowledge-world/shared";
import { rewriteConfigToMock } from "./global-mock-llm-setup.js";
import { startMockLlmServer } from "./mock-llm-server.js";

test("local E2E gateways bypass user proxies for discovery and all models", () => {
  const connection: LlmConnection = {
    name: "Gateway", base_url: "https://gateway.example/v1", protocol: "openai", provider: "custom",
    proxy: { enabled: true, url: "http://proxy.example:7890", for_list: true, for_models: true },
    models: [{ model: "inherited" }, { model: "custom", proxy_url: "http://proxy.example:7891" }],
    default_model: "inherited",
  };
  rewriteConfigToMock({ llms: { gateway: connection } }, 8181);
  expect(connectionProxyUrl(connection.proxy, "for_list")).toBeUndefined();
  for (const row of connection.models) {
    const resolved = connectionModel(connection, row.model);
    expect(resolved?.base_url).toBe("http://127.0.0.1:8181/v1");
    expect(resolved?.proxy_url).toBeUndefined();
  }
});

// Only tunnel to a second loopback fixture so we can observe the actual route at the destination.
async function startProxy(target: string, fixture: string) {
  const server = createServer();
  const sockets = new Set<Socket>();
  server.on("connect", (request, client, head) => {
    if (request.url !== new URL(target).host) return client.destroy();
    const upstream = connect(Number(new URL(fixture).port), "127.0.0.1", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(client).pipe(upstream);
    });
    sockets.add(upstream);
    upstream.on("error", () => client.destroy());
    client.on("error", () => upstream.destroy());
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => { sockets.delete(upstream); client.destroy(); });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing proxy port");
  return {
    port: String(address.port),
    close: () => {
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  };
}

for (const layout of ["desktop", "mobile"]) {
  test(`LLM proxy: discovery, inherited calls and forced direct (${layout})`, async ({ page, baseURL }) => {
    const direct = await startMockLlmServer({ reply: "DIRECT_GATEWAY" });
    const proxied = await startMockLlmServer({ reply: "PROXY_GATEWAY" });
    const proxy = await startProxy(direct.baseUrl, proxied.baseUrl);
    const user = "e2eproxy" + randomUUID().replaceAll("-", "").slice(0, 10);
    try {
      if (layout === "mobile") await page.setViewportSize({ width: 360, height: 740 });
      else {
        await page.addInitScript(() => Object.assign(window, { electronAPI: {
          deploymentMode: "desktop", getDataDir: async () => "test-data",
        } }));
        await page.route("http://localhost:3001/**", route => {
          const url = new URL(route.request().url());
          // Electron would otherwise write the real default user's settings.
          const path = url.pathname.replace(/\/default(?=\/|$)/, "/" + user);
          return route.continue({ url: baseURL + path + url.search });
        });
      }
      await page.route("**/api/auth/status", route => route.fulfill({ json: { authenticated: false, authConfigured: false } }));
      await page.goto("/?user=" + user);
      if (layout === "mobile") {
        await page.getByRole("navigation").getByRole("button", { name: /聊天|对话|Chat|對話/ }).click();
      }
      await page.getByTestId("model-seat-trigger").click();
      const panel = page.getByRole("region", { name: /LLM/ });
      await panel.getByRole("button", { name: /自定义网关|自訂閘道|Custom endpoint/ }).click();
      await panel.getByLabel(/配置名称|設定名稱|Configuration name/).fill("Proxy test");
      await panel.getByLabel(/API地址|API 位址|API Endpoint/i).fill(direct.baseUrl + "/v1");
      await panel.getByLabel(/API密钥|API 金鑰|API Key/i).fill("test-only");
      await panel.getByRole("switch", { name: /使用代理|Use proxy/ }).click();
      const port = panel.getByLabel(/端口|連接埠|^Port$/);
      await expect(port).toBeFocused();
      await port.fill(proxy.port);
      expect(await panel.locator(".llm-proxy-address").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      await panel.getByRole("button", { name: /获取模型列表|取得模型清單|Fetch model list/ }).click();
      await expect.poll(() => proxied.requests.length).toBe(1);
      expect(proxied.requests[0].method).toBe("GET");
      await panel.getByLabel(/首个模型 ID|第一個模型 ID|First model ID/).fill("gpt-6.2-sol");
      const probe = panel.getByRole("button", { name: /测试连通性|測試連線|Test Connectivity/ });
      await probe.click();
      await expect(panel.getByText(/测试通过|測試通過|Test passed/i)).toBeVisible();
      await expect.poll(() => proxied.requests.length).toBe(2);
      expect(proxied.requests[1].method).toBe("POST");
      expect(direct.requests.length).toBe(0);
      await panel.getByLabel(/模型代理|Model proxy/).selectOption("direct");
      await probe.click();
      await expect(panel.getByText(/测试通过|測試通過|Test passed/i)).toBeVisible();
      await expect.poll(() => direct.requests.length).toBe(1);
      expect(direct.requests[0].method).toBe("POST");
      await panel.getByRole("button", { name: /^(创建配置|建立設定|Create)$/ }).click();
      await expect(page.getByTestId("settings-drawer")).toHaveAttribute("aria-hidden", "true");
      const saved = await page.request.get("/api/config/" + user + "/connections");
      await expect(saved).toBeOK();
      expect((await saved.json()).connections[0]).toMatchObject({
        proxy: { enabled: true, url: "http://127.0.0.1:" + proxy.port, for_list: true, for_models: true },
        models: [{ model: "gpt-6.2-sol", proxy_url: null }],
      });

      // Exercise the saved session route as well as the unsaved connectivity probe.
      const trigger = page.getByTestId("model-seat-trigger");
      const menu = page.getByTestId("model-seat-menu");
      const manage = async () => {
        if (!await menu.isVisible()) await trigger.click();
        await page.getByRole("button", { name: /管理模型|Manage models/ }).click();
      };
      const send = async (model: string, gateway: "DIRECT_GATEWAY" | "PROXY_GATEWAY", count = 1) => {
        await expect(trigger).toContainText(model);
        if (await menu.isVisible()) await trigger.press("Escape");
        const prompt = "Route check " + model + " " + count;
        await page.locator("textarea").first().fill(prompt);
        await page.getByRole("button", { name: /^(发送消息|傳送訊息|Send message)$/ }).click();
        await expect(page.getByText(gateway, { exact: true })).toHaveCount(count, { timeout: 15_000 });
        await expect(page.getByRole("button", { name: /停止生成|停止產生|Stop generating/ })).toHaveCount(0, { timeout: 15_000 });
        const destination = gateway === "DIRECT_GATEWAY" ? direct : proxied;
        // Follow-up guidance can use the global default after the main response.
        const chat = destination.requests.find(request => request.body.includes(prompt) && request.body.includes('"tools"'));
        expect(JSON.parse(chat?.body ?? "null")).toMatchObject({ model, stream: true });
      };
      await send("gpt-6.2-sol", "DIRECT_GATEWAY");
      await manage();
      await panel.getByRole("button", { name: /^(添加模型|新增模型|Add model)$/ }).click();
      const inherited = "deepseek-v4.1-flash";
      await panel.getByRole("checkbox", { name: inherited }).check();
      expect(proxied.requests.at(-1)?.method).toBe("GET");
      await panel.getByRole("button", { name: /添加 1|新增 1|Add models \(1\)/ }).click();
      await expect(page.getByTestId("settings-drawer")).toHaveAttribute("aria-hidden", "true");
      if (!await menu.isVisible()) await trigger.click();
      await page.getByTestId("model-seat-model-" + inherited).click();
      await send(inherited, "PROXY_GATEWAY");
      await manage();
      await panel.getByRole("button", { name: /编辑连接|編輯連線|Edit connection/ }).click();
      await panel.getByRole("switch", { name: /使用代理|Use proxy/ }).click();
      await panel.getByRole("button", { name: /^(保存|儲存|Save)$/ }).click();
      await expect(page.getByTestId("settings-drawer")).toHaveAttribute("aria-hidden", "true");
      await send(inherited, "DIRECT_GATEWAY", 2);
    } finally {
      proxy.close();
      await Promise.all([direct.close(), proxied.close()]);
    }
  });
}
