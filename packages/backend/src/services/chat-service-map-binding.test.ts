import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { removeDirWithRetry } from "../_test-utils.js";
import { ChatService } from "./chat-service.js";
import {
  createTwoMapsV1,
  FIXTURE_MAP_A,
  FIXTURE_MAP_B,
} from "../test-cases/_fixtures/multi-map/fixtures.js";
import { resolveDataSpace, resolveLayout } from "./knowledge-maps/paths.js";

/**
 * 会话—地图硬绑定：创建时记录归属图，会话不许跨知识地图。
 *
 * 背景：会话按目录隔离（`<space>/maps/<mapId>/chat-sessions/`），但绑定是隐式的；
 * 会话 ID 只是时间戳+进程计数器，理论上两张图可出现同 ID 不同内容的会话，
 * 而前端 last-session 指针又是全局 key——切图后可能读到另一张图的同名会话
 * （或一次注定 404 的读取）。显式记录 map_id 并在读取时校验，串图即视为不存在。
 *
 * 约定：
 * - V1：createSession 记录 map_id=dirKey；readSession 校验，不符返回 null；
 *   缺字段的老文件懒回填（搭已有 backfill 便车，写一次即稳定）。
 * - V0：无地图概念，map_id 缺席，行为与旧字节一致。
 * - chat 会话在版本化数据系统之外（见 ChatSessionSchema 注释），加可选字段不 bump 版本。
 */
const TEST_DIR = path.join(process.cwd(), "data-test-chat-map-binding");

function spaceOf() {
  return resolveDataSpace(resolveLayout(TEST_DIR), "default");
}

describe("chat-service map binding", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("V1: createSession 记录归属图（A/B 各归各）", async () => {
    await createTwoMapsV1(TEST_DIR);
    const space = spaceOf();
    const chat = new ChatService(space.mapsDir);
    const a = await chat.createSession(FIXTURE_MAP_A, { title: "A 会话" });
    const b = await chat.createSession(FIXTURE_MAP_B, { title: "B 会话" });
    assert.equal(a.map_id, FIXTURE_MAP_A);
    assert.equal(b.map_id, FIXTURE_MAP_B);
    // 落盘同样带归属（自描述数据，排查/迁移可直接看文件）。
    const aOnDisk = (await fse.readJson(
      path.join(space.mapDirOf(FIXTURE_MAP_A), "chat-sessions", `${a.id}.json`),
    )) as { map_id?: unknown };
    assert.equal(aOnDisk.map_id, FIXTURE_MAP_A);
  });

  it("V1: 同 ID 会话分属两图时互不可见（串图即不存在）", async () => {
    await createTwoMapsV1(TEST_DIR);
    const space = spaceOf();
    const chat = new ChatService(space.mapsDir);
    const a = await chat.createSession(FIXTURE_MAP_A, { title: "A 会话" });
    // 模拟错位文件：把 A 的会话文件原样拷贝进 B 目录（手工搬运/损坏场景）。
    await fse.copy(
      path.join(space.mapDirOf(FIXTURE_MAP_A), "chat-sessions", `${a.id}.json`),
      path.join(space.mapDirOf(FIXTURE_MAP_B), "chat-sessions", `${a.id}.json`),
    );
    // 在 B 的 scope 下读到的是“归属为 A”的文件 → 必须视为不存在。
    assert.equal(await chat.readSession(FIXTURE_MAP_B, a.id), null);
    // A 的 scope 下照常可读。
    const back = await chat.readSession(FIXTURE_MAP_A, a.id);
    assert.ok(back);
    assert.equal(back!.map_id, FIXTURE_MAP_A);
  });

  it("V1: 缺字段老文件懒回填 map_id（一次写盘即稳定）", async () => {
    await createTwoMapsV1(TEST_DIR);
    const space = spaceOf();
    const chat = new ChatService(space.mapsDir);
    const a = await chat.createSession(FIXTURE_MAP_A, { title: "老会话" });
    // 抹掉 map_id，模拟升级前的老文件。
    const filePath = path.join(space.mapDirOf(FIXTURE_MAP_A), "chat-sessions", `${a.id}.json`);
    const raw = (await fse.readJson(filePath)) as Record<string, unknown>;
    delete raw.map_id;
    await fse.writeJson(filePath, raw, { spaces: 2 });
    const back = await chat.readSession(FIXTURE_MAP_A, a.id);
    assert.ok(back);
    assert.equal(back!.map_id, FIXTURE_MAP_A);
    const onDisk = (await fse.readJson(filePath)) as { map_id?: unknown };
    assert.equal(onDisk.map_id, FIXTURE_MAP_A);
  });

  it("V0: 无地图概念，map_id 缺席且读不回填（零回归）", async () => {
    const chat = new ChatService(TEST_DIR);
    const s = await chat.createSession("user1", { title: "单图会话" });
    assert.equal(s.map_id, undefined);
    const filePath = path.join(TEST_DIR, "user1", "chat-sessions", `${s.id}.json`);
    const before = await fse.readJson(filePath) as Record<string, unknown>;
    assert.ok(!("map_id" in before));
    const back = await chat.readSession("user1", s.id);
    assert.ok(back);
    assert.equal(back!.map_id, undefined);
    const after = await fse.readJson(filePath) as Record<string, unknown>;
    assert.ok(!("map_id" in after), "V0 读不应写入 map_id");
  });
});
