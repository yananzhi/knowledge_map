import { describe, it, expect } from "vitest";
import { joinDisplayPath, parentDir, baseName, breadcrumb } from "./file-path.js";

describe("joinDisplayPath", () => {
  it("空相对路径返回根（去尾部分隔符）", () => {
    expect(joinDisplayPath("D:/work/x/", "")).toBe("D:/work/x");
  });

  it("Windows 反斜杠根用反斜杠连接", () => {
    expect(joinDisplayPath("D:\\work\\x", "a/b.yaml")).toBe("D:\\work\\x\\a\\b.yaml");
  });

  it("POSIX 根用正斜杠连接", () => {
    expect(joinDisplayPath("/home/u/x", "a/b.yaml")).toBe("/home/u/x/a/b.yaml");
  });

  it("相对路径两侧多余分隔符被清理", () => {
    expect(joinDisplayPath("/r", "/a/b.yaml")).toBe("/r/a/b.yaml");
  });
});

describe("parentDir / baseName", () => {
  it("顶层路径父目录为空", () => {
    expect(parentDir("graph.yaml")).toBe("");
  });

  it("多级路径取父目录与文件名", () => {
    expect(parentDir("a/b/c.yaml")).toBe("a/b");
    expect(baseName("a/b/c.yaml")).toBe("c.yaml");
    expect(baseName("c.yaml")).toBe("c.yaml");
  });
});

describe("breadcrumb", () => {
  it("根目录只有一项", () => {
    expect(breadcrumb("项目根", "")).toEqual([{ label: "项目根", rel: "" }]);
  });

  it("多级逐段累积 rel", () => {
    expect(breadcrumb("数据", "a/b")).toEqual([
      { label: "数据", rel: "" },
      { label: "a", rel: "a" },
      { label: "b", rel: "a/b" },
    ]);
  });
});
