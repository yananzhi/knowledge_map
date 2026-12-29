/**
 * CJK-friendly 强调规范回归：聊天回复等 react-markdown 渲染路径也应把
 * `**……。**后文` 这种 CommonMark 不认的写法渲染成 <strong>。
 */
import { describe, it, expect } from "vitest";
import { render } from "@testing-library/react";
import { MessageContent } from "./MessageContent.js";

const t = (key: string) => key;

describe("MessageContent CJK-friendly 加粗", () => {
  it("闭合 ** 前是句号、后紧跟中文时仍渲染为 <strong>", () => {
    const { container } = render(
      <MessageContent
        content={"因此，这套旧算法得到：**车内与地面都认为两端在第 3 秒同时被击中。**绝对同时性保住了。"}
        streaming={false}
        t={t}
      />,
    );
    const strong = container.querySelector("strong");
    expect(strong).not.toBeNull();
    expect(strong?.textContent).toContain("同时被击中。");
    expect(container.textContent).not.toContain("**");
    expect(container.textContent).toContain("绝对同时性保住了");
  });

  it("冒号结尾的加粗（skill 错误例）也渲染为 <strong>", () => {
    const { container } = render(
      <MessageContent content={"**页面定位：**本页说明"} streaming={false} t={t} />,
    );
    expect(container.querySelector("strong")?.textContent).toBe("页面定位：");
    expect(container.textContent).not.toContain("**");
  });

  it("未闭合的 ** 仍保持字面量", () => {
    const { container } = render(
      <MessageContent content={"**这里没有闭合的中文"} streaming={false} t={t} />,
    );
    expect(container.querySelector("strong")).toBeNull();
    expect(container.textContent).toContain("**");
  });
});
