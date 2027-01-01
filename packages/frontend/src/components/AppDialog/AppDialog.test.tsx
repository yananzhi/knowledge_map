import { describe, it, expect, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, act } from "@testing-library/react";
import "@testing-library/jest-dom";
import {
  AppDialogHost,
  alertDialog,
  confirmDialog,
  promptDialog,
  resetAppDialogQueue,
  unsavedDialog,
} from "./index.js";

afterEach(() => {
  cleanup();
});

describe("AppDialogHost", () => {
  it("alertDialog 渲染站内弹窗并在点击确认后 resolve", async () => {
    render(<AppDialogHost />);
    let settled = false;
    let promise!: Promise<void>;
    act(() => {
      promise = alertDialog({ title: "导入完成", message: "已导入 3 个页面" }).then(() => {
        settled = true;
      });
    });

    const dialog = await screen.findByTestId("app-dialog");
    expect(dialog).toHaveAttribute("data-dialog-kind", "alert");
    expect(dialog).toHaveAttribute("role", "alertdialog");
    expect(screen.getByText("导入完成")).toBeInTheDocument();
    expect(screen.getByTestId("app-dialog-message")).toHaveTextContent("已导入 3 个页面");
    expect(screen.queryByTestId("app-dialog-cancel")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("app-dialog-confirm"));
    await promise;
    expect(settled).toBe(true);
    expect(screen.queryByTestId("app-dialog")).not.toBeInTheDocument();
  });

  it("confirmDialog 区分确认与取消，并透传 tone 属性", async () => {
    render(<AppDialogHost />);

    let acceptPromise!: Promise<boolean>;
    act(() => {
      acceptPromise = confirmDialog({
        title: "删除配置",
        message: "删除这份 LLM 配置？",
        confirmLabel: "删除",
        tone: "danger",
      });
    });

    const dialog = await screen.findByTestId("app-dialog");
    expect(dialog).toHaveAttribute("data-dialog-kind", "confirm");
    expect(dialog).toHaveAttribute("data-tone", "danger");
    expect(screen.getByTestId("app-dialog-confirm")).toHaveTextContent("删除");
    fireEvent.click(screen.getByTestId("app-dialog-confirm"));
    expect(await acceptPromise).toBe(true);

    let cancelPromise!: Promise<boolean>;
    act(() => {
      cancelPromise = confirmDialog({
        title: "未保存的修改",
        message: "放弃未保存的修改？",
        tone: "warning",
      });
    });
    expect(await screen.findByTestId("app-dialog")).toHaveAttribute("data-tone", "warning");
    fireEvent.click(screen.getByTestId("app-dialog-cancel"));
    expect(await cancelPromise).toBe(false);
  });

  it.each([
    ["confirm", "save"],
    ["discard", "discard"],
    ["cancel", "cancel"],
  ] as const)("unsavedDialog 的 %s 按钮返回 %s", async (button, result) => {
    render(<AppDialogHost />);
    let choice!: ReturnType<typeof unsavedDialog>;
    act(() => {
      choice = unsavedDialog({ message: "是否保存依赖树？" });
    });
    expect(screen.getByRole("alertdialog", { name: "未保存的修改" })).toBeInTheDocument();
    expect(screen.getByTestId("app-dialog-confirm")).toHaveTextContent("保存");
    expect(screen.getByTestId("app-dialog-discard")).toHaveTextContent("放弃");
    expect(screen.getByTestId("app-dialog-cancel")).toHaveTextContent("取消");
    fireEvent.click(screen.getByTestId(`app-dialog-${button}`));
    expect(await choice).toBe(result);
    expect(screen.queryByTestId("app-dialog")).not.toBeInTheDocument();
  });

  it.each(["Esc", "遮罩", "关闭", "重置队列"])("unsavedDialog 通过 %s 退出只取消，不保存也不放弃", async (action) => {
    render(<AppDialogHost />);
    let choice!: ReturnType<typeof unsavedDialog>;
    act(() => {
      choice = unsavedDialog({ message: "是否保存依赖树？" });
    });
    const dialog = screen.getByTestId("app-dialog");
    if (action === "Esc") fireEvent(dialog, new Event("cancel", { cancelable: true }));
    else if (action === "遮罩") fireEvent.click(dialog);
    else if (action === "关闭") fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    else act(() => resetAppDialogQueue());
    expect(await choice).toBe("cancel");
    expect(screen.queryByTestId("app-dialog")).not.toBeInTheDocument();
  });

  it("promptDialog 支持默认值、修改提交与取消返回 null", async () => {
    render(<AppDialogHost />);

    let okPromise!: Promise<string | null>;
    act(() => {
      okPromise = promptDialog({
        title: "重命名地图",
        message: "请输入新的地图名称",
        defaultValue: "旧名",
      });
    });

    const input = await screen.findByTestId("app-dialog-input");
    expect(input).toHaveValue("旧名");
    fireEvent.change(input, { target: { value: "新名" } });
    fireEvent.click(screen.getByTestId("app-dialog-confirm"));
    expect(await okPromise).toBe("新名");

    let cancelPromise!: Promise<string | null>;
    act(() => {
      cancelPromise = promptDialog("新地图名称");
    });
    await screen.findByTestId("app-dialog-input");
    fireEvent.click(screen.getByTestId("app-dialog-cancel"));
    expect(await cancelPromise).toBeNull();
  });

  it("支持顺序排队：前一个关闭后自动弹出下一个", async () => {
    render(<AppDialogHost />);

    let first!: Promise<boolean>;
    let second!: Promise<void>;
    act(() => {
      first = confirmDialog("第一条确认");
      second = alertDialog("第二条提示");
    });

    expect(await screen.findByTestId("app-dialog-message")).toHaveTextContent("第一条确认");
    fireEvent.click(screen.getByTestId("app-dialog-confirm"));
    expect(await first).toBe(true);

    await waitFor(() =>
      expect(screen.getByTestId("app-dialog-message")).toHaveTextContent("第二条提示"),
    );
    fireEvent.click(screen.getByTestId("app-dialog-confirm"));
    await second;
    expect(screen.queryByTestId("app-dialog")).not.toBeInTheDocument();
  });

  it("多个 AppDialogHost 同时挂载时仅主宿主渲染单个弹窗", async () => {
    render(
      <>
        <AppDialogHost />
        <AppDialogHost />
      </>,
    );

    let promise!: Promise<void>;
    act(() => {
      promise = alertDialog("只弹一次");
    });
    expect(await screen.findAllByTestId("app-dialog")).toHaveLength(1);
    fireEvent.click(screen.getByTestId("app-dialog-confirm"));
    await promise;
  });
});
