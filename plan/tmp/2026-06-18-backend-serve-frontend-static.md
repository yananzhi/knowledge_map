# Plan: 后端添加前端静态文件服务，支持浏览器访问 localhost:3001

## Context

Phase 1（Electron fork HTTP 子进程）已实施完成，API 可通过浏览器访问（`/api/health` 正常）。
但后端没有 serve 前端静态文件，`GET /` 返回 404。需要添加 `@fastify/static` 让浏览器访问 `http://localhost:3001/` 也能看到完整前端界面。

## 改动

1. `packages/backend/package.json` — 添加 `@fastify/static` 依赖
2. `packages/backend/src/server-main.ts` — 添加静态文件服务 + SPA fallback + `resolveFrontendDistPath()`

## 不改

- `app.ts`（共享层）、`index.ts`（服务端入口）、Electron main.ts、前端代码

## 验证

1. 全量编译 + mock 测试
2. `http://localhost:3001/` → 前端界面
3. `http://localhost:3001/api/health` → 仍正常
4. 服务端模式不受影响
