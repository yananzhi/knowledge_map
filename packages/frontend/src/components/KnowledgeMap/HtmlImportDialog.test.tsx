import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom";
import { HtmlImportDialog, scanExternalRefs } from "./HtmlImportDialog.js";
vi.mock("../../services/api/index.js", () => ({ getDefaultBaseUrl: () => "http://127.0.0.1:4567" }));

describe("scanExternalRefs", () => {
  it("bundled formula resources are available after import", () => {
    expect(scanExternalRefs('<script src="/api/page-assets/katex/0.16.11/katex.min.js"></script>')).toEqual([]);
  });
  it("收集相对路径资源", () => {
    const html = '<img src="./img.png"><link href="style.css"><script src="/abs.js"></script>';
    expect(scanExternalRefs(html)).toEqual(expect.arrayContaining(["./img.png", "style.css", "/abs.js"]));
  });

  it("忽略外链和 data:、锚点", () => {
    const html = '<img src="https://cdn.example.com/a.png"><img src="data:image/png;base64,xxx"><a href="#top">x</a><a href="javascript:void(0)">y</a>';
    expect(scanExternalRefs(html)).toEqual([]);
  });

  it("去重", () => {
    const html = '<img src="a.png"><img src="a.png">';
    expect(scanExternalRefs(html)).toEqual(["a.png"]);
  });
});

describe("HtmlImportDialog", () => {
  it("preview localizes legacy CDN and new resource URLs before the iframe loads", () => {
    const html = '<script src="https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.js"></script><link href="/api/page-assets/katex/0.16.11/katex.min.css">';
    render(<HtmlImportDialog open nodeLabel="x" fileName="old.html" fileSize={100} content={html} onClose={vi.fn()} onConfirm={vi.fn()} />);
    const srcdoc = screen.getByTestId("html-import-preview").getAttribute("srcdoc");
    expect(srcdoc).toContain("http://127.0.0.1:4567/api/page-assets/katex/0.16.11/katex.min.js");
    expect(srcdoc).toContain("http://127.0.0.1:4567/api/page-assets/katex/0.16.11/katex.min.css");
    expect(srcdoc).not.toContain("cdn.jsdelivr.net");
  });
  it("渲染预览 iframe 与文件信息，无警告时不显示警告块", async () => {
    const html = "<html><body><h1>hi</h1></body></html>";
    render(
      <HtmlImportDialog
        open={true}
        nodeLabel="偷金子"
        fileName="game.html"
        fileSize={1024}
        content={html}
        onClose={vi.fn()}
        onConfirm={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    expect(screen.getByTestId("html-import-dialog")).toBeInTheDocument();
    const iframe = screen.getByTestId("html-import-preview") as HTMLIFrameElement;
    expect(iframe.getAttribute("srcdoc")).toBe(html);
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts");
    expect(screen.queryByTestId("html-import-warnings")).not.toBeInTheDocument();
  });

  it("有相对资源时显示警告列表", () => {
    const html = '<html><body><img src="./local.png"><script src="app.js"></script></body></html>';
    render(
      <HtmlImportDialog
        open={true}
        nodeLabel="x"
        fileName="x.html"
        fileSize={512}
        content={html}
        onClose={vi.fn()}
        onConfirm={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    expect(screen.getByTestId("html-import-warnings")).toBeInTheDocument();
    expect(screen.getByText("./local.png")).toBeInTheDocument();
  });

  it("确认按钮调用 onConfirm 并显示进度条/转圈", async () => {
    const onConfirm = vi.fn().mockImplementation(() => new Promise<void>((resolve) => setTimeout(resolve, 50)));
    render(
      <HtmlImportDialog
        open={true}
        nodeLabel="x"
        fileName="x.html"
        fileSize={100}
        content="<html><body>hi</body></html>"
        onClose={vi.fn()}
        onConfirm={onConfirm}
      />,
    );
    fireEvent.click(screen.getByTestId("html-import-confirm"));
    expect(await screen.findByTestId("html-import-progress")).toBeInTheDocument();
    expect(screen.getByTestId("html-import-spinner")).toBeInTheDocument();
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("open=false 时不渲染", () => {
    render(
      <HtmlImportDialog
        open={false}
        nodeLabel="x"
        fileName="x.html"
        fileSize={100}
        content="<html></html>"
        onClose={vi.fn()}
        onConfirm={vi.fn()}
      />,
    );
    expect(screen.queryByTestId("html-import-dialog")).not.toBeInTheDocument();
  });
});
