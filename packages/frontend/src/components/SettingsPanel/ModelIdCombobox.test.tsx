import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import "@testing-library/jest-dom";
import { useState } from "react";
import { AppDialogHost } from "../AppDialog/index.js";
import { LlmConnectionManager } from "./LlmConnectionManager.js";
import { ModelIdCombobox } from "./ModelIdCombobox.js";

const { connectionRequest, connectionProbe, modelMetadataRequest } = vi.hoisted(() => ({
  connectionRequest: vi.fn(),
  connectionProbe: vi.fn(),
  modelMetadataRequest: vi.fn(),
}));

vi.mock("../../services/api/llm-connections.js", () => ({
  connectionRequest,
  connectionProbe,
  modelMetadataRequest,
}));

function ComboboxHarness({ options, onSubmit }: { options: string[]; onSubmit?: () => void }) {
  const [value, setValue] = useState("");
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit?.();
      }}
    >
      <ModelIdCombobox label="首个模型 ID" value={value} options={options} onChange={setValue} />
    </form>
  );
}

beforeEach(() => {
  connectionRequest.mockReset();
  connectionProbe.mockReset();
  modelMetadataRequest.mockReset();
  modelMetadataRequest.mockResolvedValue({});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ModelIdCombobox", () => {
  it("不使用原生 datalist，点击输入框展开站内下拉并支持筛选与选择", () => {
    render(<ComboboxHarness options={["gpt-6.3-astra", "claude-sonnet-4", "gpt-6.3-astra"]} />);
    const input = screen.getByLabelText("首个模型 ID");
    expect(input).not.toHaveAttribute("list");
    expect(input).toHaveAttribute("autocomplete", "off");
    expect(document.querySelector("datalist")).toBeNull();

    fireEvent.focus(input);
    const list = screen.getByTestId("llm-model-combobox-list");
    const options = within(list).getAllByRole("option");
    expect(options).toHaveLength(2);

    fireEvent.change(input, { target: { value: "astra" } });
    expect(within(screen.getByTestId("llm-model-combobox-list")).getAllByRole("option")).toHaveLength(1);

    fireEvent.click(screen.getByRole("option", { name: "gpt-6.3-astra" }));
    expect(input).toHaveValue("gpt-6.3-astra");
    expect(screen.queryByTestId("llm-model-combobox-list")).not.toBeInTheDocument();
  });

  it("支持方向键切换、Enter 选中不触发表单提交、Escape 只关下拉不冒泡", () => {
    const onSubmit = vi.fn();
    const onParentKeyDown = vi.fn();
    render(
      <div onKeyDown={onParentKeyDown}>
        <ComboboxHarness options={["model-1", "model-2"]} onSubmit={onSubmit} />
      </div>,
    );

    const input = screen.getByLabelText("首个模型 ID");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(screen.getByTestId("llm-model-combobox-list")).toBeInTheDocument();
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(input).toHaveValue("model-2");
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.queryByTestId("llm-model-combobox-list")).not.toBeInTheDocument();

    fireEvent.focus(input);
    expect(screen.getByTestId("llm-model-combobox-list")).toBeInTheDocument();
    onParentKeyDown.mockClear();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByTestId("llm-model-combobox-list")).not.toBeInTheDocument();
    expect(onParentKeyDown).not.toHaveBeenCalled();
  });

  it("点击外部区域关闭下拉，且支持直接手动输入列表中没有的模型 ID", () => {
    render(<ComboboxHarness options={["gpt-6.3-astra"]} />);
    const input = screen.getByLabelText("首个模型 ID");
    fireEvent.focus(input);
    expect(screen.getByTestId("llm-model-combobox-list")).toBeInTheDocument();

    fireEvent.pointerDown(document.body);
    expect(screen.queryByTestId("llm-model-combobox-list")).not.toBeInTheDocument();

    fireEvent.change(input, { target: { value: "custom-model-v9" } });
    expect(input).toHaveValue("custom-model-v9");
    expect(screen.queryByTestId("llm-model-combobox-list")).not.toBeInTheDocument();
  });
});

describe("添加 LLM 配置：站内下拉与放弃修改确认框", () => {
  it("获取模型列表后点击首个模型 ID 弹出站内下拉；脏状态下取消弹出站内确认框而非原生 window.confirm", async () => {
    const nativeConfirm = vi.spyOn(window, "confirm");
    connectionRequest.mockResolvedValue({ active_llm: null, connections: [] });
    connectionProbe.mockResolvedValue({ ok: true, models: ["gpt-6.3-astra"] });

    render(
      <>
        <AppDialogHost />
        <LlmConnectionManager userId="u1" onChanged={vi.fn()} />
      </>,
    );

    fireEvent.click(await screen.findByRole("button", { name: "添加 LLM 配置" }));
    fireEvent.click(screen.getByRole("button", { name: "自定义网关" }));

    fireEvent.change(screen.getByLabelText("API密钥"), { target: { value: "sk-test" } });
    fireEvent.change(screen.getByLabelText("API地址"), { target: { value: "https://api.example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "获取模型列表" }));

    await screen.findByText(/已获取 1 个可用模型/);
    expect(document.querySelector("datalist")).toBeNull();

    const firstModelInput = screen.getByLabelText("首个模型 ID");
    fireEvent.click(firstModelInput);
    const option = await screen.findByRole("option", { name: "gpt-6.3-astra" });
    fireEvent.click(option);
    expect(firstModelInput).toHaveValue("gpt-6.3-astra");

    // 取消时弹出站内确认框（不调用 window.confirm），先点取消保留弹窗，再点放弃关闭弹窗
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    const confirmDialog = await screen.findByTestId("app-dialog");
    expect(confirmDialog).toHaveAttribute("data-dialog-kind", "confirm");
    expect(screen.getByTestId("app-dialog-message")).toHaveTextContent("放弃未保存的修改");
    expect(nativeConfirm).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("app-dialog-cancel"));
    await waitFor(() => expect(screen.queryByTestId("app-dialog")).not.toBeInTheDocument());
    expect(screen.getByLabelText("首个模型 ID")).toHaveValue("gpt-6.3-astra");

    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    fireEvent.click(await screen.findByTestId("app-dialog-confirm"));
    await waitFor(() => expect(screen.queryByLabelText("首个模型 ID")).not.toBeInTheDocument());
    expect(nativeConfirm).not.toHaveBeenCalled();
  });
});
