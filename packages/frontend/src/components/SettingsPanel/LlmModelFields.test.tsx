import { describe, it, expect } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom";
import { useState } from "react";
import type { LlmModel } from "@knowledge-world/shared";
import { LlmModelFields } from "./LlmModelFields.js";

let latest: LlmModel;

function Harness({ initial, protocol = "openai" }: { initial: LlmModel; protocol?: "openai" | "anthropic" }) {
  const [model, setModel] = useState(initial);
  latest = model;
  return <LlmModelFields model={model} protocol={protocol} onPatch={fields => setModel({ ...model, ...fields })} />;
}

describe("LlmModelFields token 简写输入", () => {
  it("已有大数显示为紧凑写法", () => {
    render(<Harness initial={{ model: "m", context_window_tokens: 1000000, max_tokens: 384000 }} />);
    expect(screen.getByLabelText(/上下文窗口/)).toHaveValue("1M");
    expect(screen.getByLabelText(/最大输出/)).toHaveValue("384K");
  });

  it("输入 K/M 简写会换算成真实 token 数，失焦后规范化显示", () => {
    render(<Harness initial={{ model: "m" }} />);
    const context = screen.getByLabelText(/上下文窗口/);
    const output = screen.getByLabelText(/最大输出/);

    fireEvent.change(context, { target: { value: "1.5M" } });
    expect(latest.context_window_tokens).toBe(1500000);
    expect(context).toHaveValue("1.5M");

    fireEvent.change(output, { target: { value: "384k" } });
    expect(latest.max_tokens).toBe(384000);
    fireEvent.blur(output);
    expect(output).toHaveValue("384K");
  });

  it("纯数字失焦后也会规范成紧凑写法", () => {
    render(<Harness initial={{ model: "m" }} />);
    const context = screen.getByLabelText(/上下文窗口/);
    fireEvent.change(context, { target: { value: "1000000" } });
    expect(latest.context_window_tokens).toBe(1000000);
    fireEvent.blur(context);
    expect(context).toHaveValue("1M");
  });

  it("非法字符被忽略，无法解析的草稿失焦回退到上一次合法值", () => {
    render(<Harness initial={{ model: "m", context_window_tokens: 128000 }} />);
    const context = screen.getByLabelText(/上下文窗口/);
    fireEvent.change(context, { target: { value: "12X" } });
    expect(context).toHaveValue("128K");
    expect(latest.context_window_tokens).toBe(128000);

    fireEvent.change(context, { target: { value: "1." } });
    fireEvent.blur(context);
    expect(latest.context_window_tokens).toBe(128000);
    expect(context).toHaveValue("128K");

    fireEvent.change(context, { target: { value: "." } });
    fireEvent.blur(context);
    expect(latest.context_window_tokens).toBe(128000);
    expect(context).toHaveValue("128K");
  });

  it("清空输入会清掉对应字段", () => {
    render(<Harness initial={{ model: "m", max_tokens: 30000 }} />);
    const output = screen.getByLabelText(/最大输出/);
    fireEvent.change(output, { target: { value: "" } });
    expect(latest.max_tokens).toBeUndefined();
    expect(output).toHaveValue("");
  });

  it("模型级代理地址：读取已有值、可编辑、留空即直连", () => {
    render(<Harness initial={{ model: "m", proxy_url: "http://127.0.0.1:7890" }} />);
    const proxy = screen.getByLabelText("代理地址");
    expect(proxy).toHaveValue("http://127.0.0.1:7890");
    fireEvent.change(proxy, { target: { value: "http://127.0.0.1:8888" } });
    expect(latest.proxy_url).toBe("http://127.0.0.1:8888");
    fireEvent.change(proxy, { target: { value: "" } });
    expect(latest.proxy_url).toBeUndefined();
  });

  it("thinking_budget 同样支持简写", () => {
    render(<Harness protocol="anthropic" initial={{ model: "m", thinking_mode: "enabled", thinking_budget: 10000 }} />);
    const budget = screen.getByLabelText(/思考预算/);
    expect(budget).toHaveValue("10K");
    fireEvent.change(budget, { target: { value: "32K" } });
    expect(latest.thinking_budget).toBe(32000);
  });
});
