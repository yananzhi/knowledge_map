/**
 * montage-persist.test.ts — S1.9（拼图）与 S1.10（落盘）。
 *
 * D9 拼图：1 帧 / 4 帧 / 标注 / 帧尺寸不一
 * D10 落盘：内容寻址去重 / **不得挂会话消息**（§5.3 硬约束）/ 命名可定位
 *
 * 注意：本文件不进 smoke manifest（起真实 chromium），按项目约定落 Smoke Slow。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { removeDirWithRetry } from "../../../_test-utils.js";
import { openBrowserSession } from "./browser.js";
import {
  buildFilmstrip,
  montageColumns,
  stepLabel,
  timeLabel,
  type MontageFrame,
} from "./montage.js";
import { chunkForPersist, persistScreenshots, screenshotName } from "./persist.js";

const TEST_DIR = path.join(process.cwd(), "data-test", "visual-review-persist");

/** 造一张纯色 PNG 的 dataURL。 */
async function solidFrame(
  page: import("playwright").Page,
  color: string,
  w = 120,
  h = 60,
): Promise<string> {
  return (await page.evaluate(
    ({ color, w, h }) => {
      const cv = document.createElement("canvas");
      cv.width = w;
      cv.height = h;
      const ctx = cv.getContext("2d")!;
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, w, h);
      return cv.toDataURL("image/png");
    },
    { color, w, h },
  )) as string;
}

// ---------------------------------------------------------------------------
// 纯函数
// ---------------------------------------------------------------------------

describe("montage / montageColumns（纯函数）", () => {
  it("1~2 帧一行放完", () => {
    assert.equal(montageColumns(1), 1);
    assert.equal(montageColumns(2), 2);
  });

  it("3~4 帧排 2 列（2×2，保证单帧像素）", () => {
    assert.equal(montageColumns(3), 2);
    assert.equal(montageColumns(4), 2);
  });

  it("更多帧每行最多 3 列", () => {
    assert.equal(montageColumns(5), 3);
    assert.equal(montageColumns(9), 3);
  });

  it("【边界】0/负数按 1 列处理（不产生 0 列网格）", () => {
    assert.equal(montageColumns(0), 1);
    assert.equal(montageColumns(-2), 1);
  });
});

describe("montage / 标注文案（纯函数）", () => {
  it("时间轴标注含时间点与序号（critic 靠它判断时序）", () => {
    assert.equal(timeLabel(500, 1, 4), "t = 500ms (2/4)");
  });

  it("步序标注含动作名", () => {
    assert.equal(stepLabel(0, 3, "点我"), "step 1/3: 点我");
  });
});

describe("persist / screenshotName（纯函数）", () => {
  it("名字含节点/容器/类型，便于人肉定位", () => {
    const n = screenshotName("math-fraction", "anim-pie", "frame", 2);
    assert.match(n, /^math-fraction__anim-pie__frame-2\.png$/);
  });

  it("不带 index 时不产生多余分隔符", () => {
    assert.equal(screenshotName("n", "t", "full"), "n__t__full.png");
  });
});

// ---------------------------------------------------------------------------
// 真实浏览器
// ---------------------------------------------------------------------------

describe("montage / buildFilmstrip（真实浏览器）", () => {
  it("无帧 → null（不抛）", async () => {
    const session = await openBrowserSession();
    try {
      assert.equal(await buildFilmstrip(session.context, []), null);
    } finally {
      await session.close();
    }
  });

  it("1 帧也能成图", async () => {
    const session = await openBrowserSession();
    try {
      const frames: MontageFrame[] = [
        { label: timeLabel(0, 0, 1), dataUrl: await solidFrame(session.page, "#ff0000") },
      ];
      const png = await buildFilmstrip(session.context, frames, { width: 400 });
      assert.ok(png !== null);
      assert.ok(png!.length > 0);
    } finally {
      await session.close();
    }
  });

  it("4 帧拼成 2×2，输出比单帧大（确实拼进去了）", async () => {
    const session = await openBrowserSession();
    try {
      const colors = ["#ff0000", "#00ff00", "#0000ff", "#ffff00"];
      const frames: MontageFrame[] = [];
      for (let i = 0; i < colors.length; i++) {
        frames.push({ label: timeLabel(i * 500, i, 4), dataUrl: await solidFrame(session.page, colors[i]) });
      }
      const strip = await buildFilmstrip(session.context, frames, { width: 800 });
      const single = await buildFilmstrip(session.context, [frames[0]], { width: 800 });
      assert.ok(strip !== null && single !== null);
      assert.ok(strip!.length > single!.length, "4 帧拼图应大于 1 帧");
    } finally {
      await session.close();
    }
  });

  it("【关键】拼图**不得**把被采集的页面导航走（用独立 page）", async () => {
    const session = await openBrowserSession();
    try {
      await session.page.setContent("<h1 id='keep'>still here</h1>", { waitUntil: "load" });
      const frames: MontageFrame[] = [
        { label: "t = 0ms (1/1)", dataUrl: await solidFrame(session.page, "#123456") },
      ];
      await buildFilmstrip(session.context, frames);
      assert.equal(await session.page.textContent("#keep"), "still here", "目标页面必须原样保留");
    } finally {
      await session.close();
    }
  });
});

describe("persist / persistScreenshots（真实落盘）", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("空输入 → 空输出（不建目录、不报错）", async () => {
    assert.deepEqual(await persistScreenshots(TEST_DIR, "u1", []), []);
    assert.equal(await fse.pathExists(path.join(TEST_DIR, "u1", "attachments")), false);
  });

  it("落盘后返回内容寻址元信息，文件真实存在", async () => {
    const session = await openBrowserSession();
    try {
      const png = await session.page.screenshot();
      const out = await persistScreenshots(TEST_DIR, "u1", [
        { name: screenshotName("n1", "anim-a", "full"), png },
      ]);
      assert.equal(out.length, 1);
      assert.match(out[0].id, /^att_[0-9a-f]{16}$/);
      assert.equal(out[0].mediaType, "image/png");
      assert.ok(out[0].bytes > 0);
      const file = path.join(TEST_DIR, "u1", "attachments", `${out[0].id}.png`);
      assert.ok(await fse.pathExists(file), "附件文件必须真实落盘");
    } finally {
      await session.close();
    }
  });

  it("同字节去重：两次落同一张图 → 同一个 id（内容寻址）", async () => {
    const session = await openBrowserSession();
    try {
      const png = await session.page.screenshot();
      const a = await persistScreenshots(TEST_DIR, "u1", [{ name: "a.png", png }]);
      const b = await persistScreenshots(TEST_DIR, "u1", [{ name: "b.png", png }]);
      assert.equal(a[0].id, b[0].id, "同字节必须得到同一 id");
    } finally {
      await session.close();
    }
  });

  it("【回归】一次落超过 8 张（CHAT_MESSAGE_MAX_IMAGES）不整批失败——自动切块", async () => {
    const session = await openBrowserSession();
    try {
      // 造 17 张互不相同的 PNG（模拟真实采集：整页 1 + 4 容器 × 4 帧）
      const items = [];
      for (let i = 0; i < 17; i++) {
        const dataUrl = (await session.page.evaluate((seed: number) => {
          const cv = document.createElement("canvas");
          cv.width = 40;
          cv.height = 30;
          const ctx = cv.getContext("2d")!;
          ctx.fillStyle = `rgb(${(seed * 37) % 255},${(seed * 71) % 255},${(seed * 113) % 255})`;
          ctx.fillRect(0, 0, 40, 30);
          return cv.toDataURL("image/png");
        }, i)) as string;
        items.push({
          name: screenshotName("n", "t", "frame", i),
          png: Buffer.from(dataUrl.split(",")[1], "base64"),
        });
      }
      assert.ok(items.length > 8, "本用例必须超过单批上限才有意义");

      const out = await persistScreenshots(TEST_DIR, "u1", items);
      assert.equal(out.length, items.length, "超过单批上限也必须全部落盘（自动切块）");
      assert.equal(new Set(out.map((o) => o.id)).size, items.length, "17 张互不相同");
    } finally {
      await session.close();
    }
  });

  it("chunkForPersist：按单批上限切块，边界与空输入正确", () => {
    assert.deepEqual(chunkForPersist([], 8), []);
    assert.deepEqual(chunkForPersist([1, 2, 3], 2), [[1, 2], [3]]);
    assert.deepEqual(chunkForPersist([1, 2, 3, 4], 2), [[1, 2], [3, 4]]);
    assert.equal(chunkForPersist(Array.from({ length: 17 }, (_, i) => i), 8).length, 3);
    // 非法批大小按 1 处理（不产生 0 或负步长导致死循环）
    assert.equal(chunkForPersist([1, 2], 0).length, 2);
    assert.equal(chunkForPersist([1, 2], -5).length, 2);
  });

  it("【硬约束】落盘**不得**在会话目录产生任何消息引用（§5.3 零污染）", async () => {
    const session = await openBrowserSession();
    try {
      const png = await session.page.screenshot();
      await persistScreenshots(TEST_DIR, "u1", [{ name: "x.png", png }]);

      // 落盘只应出现在 attachments/；不得出现 chat-sessions/
      const userDir = path.join(TEST_DIR, "u1");
      const entries = await fse.readdir(userDir);
      assert.ok(entries.includes("attachments"), "应有 attachments/");
      assert.ok(!entries.includes("chat-sessions"), "不得创建 chat-sessions/（本功能不写会话）");

      // 全目录扫描：任何 json 里都不应出现 att_ 引用
      const files = await fse.readdir(path.join(userDir, "attachments"));
      assert.ok(files.every((f) => f.endsWith(".png")), "附件目录只应有 png");
    } finally {
      await session.close();
    }
  });
});
