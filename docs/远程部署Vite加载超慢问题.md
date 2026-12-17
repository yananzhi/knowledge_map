# 远程部署 Vite Dev Mode 加载超慢问题

> **文档状态：⚠️ 部分过时**（2026-06 审计）
> 修复方案已落地，但文件路径已变更：scripts/→release_script/（serve-frontend.js/start.sh/restart.sh）

## 问题现象

将前端 Vite dev server 部署到远程服务器（公网 IP）后，浏览器打开页面只看到标签页标题（"KnowledgeWorld"），内容区域持续转圈加载，15-20 秒后才能看到页面内容。

本地开发时无此问题。

## 根因

**Vite dev server 不适合远程部署。** 它的设计目标是在本地局域网内提供极速的开发体验，其模块交付机制与生产构建完全不同。

### Vite Dev Mode 的模块交付机制

Vite dev mode 利用浏览器原生 ES Module（`<script type="module">`）实现"按需编译"：

1. 浏览器加载 `index.html`，发现 `<script type="module" src="/src/index.tsx">`
2. 浏览器请求 `/src/index.tsx`，Vite 即时编译后返回
3. 浏览器解析该模块的 `import` 语句，发现更多依赖，再发起请求
4. 递归重复，直到所有模块加载完毕

这个过程产生一个 **深度瀑布式的 HTTP 请求链**：

```
index.html
  └─ /src/index.tsx
       ├─ react.js (1KB wrapper → chunk-PAE2P343.js 46KB)
       ├─ react-dom_client.js (1MB)
       │    ├─ chunk-DC5AMYBS.js (10KB)
       │    ├─ chunk-NR3GVNMN.js (17KB)
       │    └─ chunk-PAE2P343.js (46KB)
       └─ /src/App.tsx
            └─ /src/components/Layout/Layout.tsx (92KB)
                 ├─ /src/components/KnowledgeMap/KnowledgeMap.tsx (152KB)
                 │    ├─ d3.js (578KB)
                 │    └─ /src/services/api.ts (59KB)
                 ├─ /src/components/ChatPanel/ChatPanel.tsx (83KB)
                 │    ├─ react-markdown.js (186KB)
                 │    ├─ remark-gfm.js (97KB)
                 │    ├─ remark-math.js (15KB)
                 │    └─ rehype-katex.js (24KB)
                 ├─ /src/components/SettingsPanel/SettingsPanel.tsx (103KB)
                 ├─ /src/components/TabBar/TabBar.tsx (25KB)
                 └─ ... 更多模块
```

### 为什么本地没问题，远程就有问题？

| 因素 | 本地 (localhost) | 远程 (公网) |
|---|---|---|
| 往返延迟 (RTT) | ~0.1ms | ~30-100ms |
| 带宽 | 不受限 | 有限 (通常 10-50Mbps) |
| HTTP/2 多路复用 | 有效但非瓶颈 | 受带宽限制，非银弹 |
| 模块编译 | 即时 (< 5ms/模块) | 同上，编译在服务端 |
| 无 gzip | 本地无需压缩 | **关键问题：Vite dev 不压缩** |

核心问题有两个：

1. **瀑布式请求链在低带宽下被严重放大**。每个模块必须等上游模块下载并解析后，浏览器才知道需要下载下游模块。即使 HTTP/2 允许并行，浏览器也无法预知需要哪些模块。本地 RTT 几乎为零，瀑布几乎无开销；远程 RTT 30-100ms × 20+ 层级 = 数秒纯等待。

2. **Vite dev mode 不支持 gzip 压缩**。开发服务器返回未经压缩的原始 JS，而 React + React-DOM + d3 + markdown 全家桶的未压缩总体积约 3MB。同等内容 gzip 后仅约 500KB。

### 量化对比

在实测环境（客户端 → 180.76.60.240）中：

**Dev Mode（修复前）：**
| 模块 | 原始大小 | 下载耗时 |
|---|---|---|
| react-dom_client.js | 1,006KB | 8.0s |
| d3.js | 578KB | 4.3s |
| react-markdown.js | 186KB | 0.3s |
| remark-gfm.js | 97KB | 0.2s |
| 其他 15+ 模块 | ~1.1MB | ~8s (瀑布) |
| **合计** | **~3MB** | **~15-20s** |

**Production Build（修复后）：**
| 资源 | 原始大小 | gzip 后 | 下载耗时 |
|---|---|---|---|
| index.html | 2KB | 0.8KB | 0.13s |
| index-xxx.js (全部打包) | 769KB | 234KB | 0.6s |
| index-xxx.css | 29KB | 8KB | 0.09s |
| /api/map/default (JSON) | 1.7KB | — | 0.13s |
| **合计** | **~800KB** | **~243KB** | **~1-2s** |

## 为什么会产生这个问题

### Vite 的设计哲学

Vite 的核心理念是"**开发时速度优先**"，它刻意选择了与传统 bundler（如 webpack）不同的架构：

- **传统 dev server**（webpack-dev-server）：先打包所有模块成一个/几个大 bundle，再提供服务。启动慢，但页面加载快（请求少）。
- **Vite dev server**：不预打包，按浏览器请求即时编译单个模块。启动极快（毫秒级），页面加载依赖瀑布式请求。

这个设计在本地开发时极其优秀——模块级 HMR 几乎即时，修改代码后刷新极快。但它有一个隐含假设：**客户端和服务端之间是低延迟、高带宽连接**（localhost 或局域网）。

### 部署时的常见误区

将 `npm run dev` 直接用于远程部署，是将开发工具当生产工具使用的典型误区。Vite 官方文档明确说明：

> Vite's dev server is not optimized for production. For production deployments, always run `npm run build` and serve the generated static assets.

但问题在于：
1. `scripts/start.sh` 使用的是 `npm run dev:frontend`（即 `vite`），没有提供生产模式启动选项
2. 小团队/个人项目常常"能跑就行"，不会专门构建生产版本
3. 本地测试一切正常，不会意识到远程性能有巨大差异

### 本项目为何尤其严重

本项目前端依赖较重：
- **d3**（578KB）— 知识地图的树形布局与缩放交互
- **react-markdown + remark-gfm + remark-math + rehype-katex**（322KB）— AI 对话中的 Markdown/KaTeX 渲染
- **react + react-dom**（1MB+）— UI 框架

这些依赖在 dev mode 下作为独立模块逐个下载，无法被浏览器并行预加载。

## 修复方案

### 新增文件

| 文件 | 作用 |
|---|---|
| `scripts/serve-frontend.js` | 生产前端服务器：静态文件服务 + gzip 压缩 + /api 反向代理（零外部依赖，仅用 Node.js 内置模块） |
| `scripts/start-prod.sh` | 生产模式启动脚本：构建前端 → 启动后端(tsx) → 启动前端(serve-frontend.js) |
| `scripts/restart-prod.sh` | 生产模式重启脚本 |

### 使用方式

```bash
# 开发模式（本地用，或远程调试时用）
bash scripts/start.sh

# 生产模式（远程部署用）
bash scripts/start-prod.sh

# 生产模式重启
bash scripts/restart-prod.sh
```

### 关键设计决策

1. **前端用 Vite build 打包**，而非 dev server。将 20+ 个模块请求合并为 1 个 JS + 1 个 CSS。
2. **gzip 压缩**在 `serve-frontend.js` 中实现。Vite build 本身不预压缩，由服务器即时压缩。
3. **后端仍用 tsx watch**（而非 tsc + node dist/）。后端 tsc 有已知类型问题，tsx 是当前最简单的运行方式。
4. **零外部依赖**。`serve-frontend.js` 只用 `http`/`fs`/`path`/`zlib`，不需要 `express`/`http-proxy`/`serve` 等，避免增加攻击面和维护负担。
5. **前端 dist/ 不提交 git**。每次部署时 `start-prod.sh` 自动构建。

## 后续改进建议

1. **代码拆分**：当前 769KB 的主 bundle 可以通过 `React.lazy()` + 动态 `import()` 拆分。例如将 d3（知识地图专有）和 markdown 全家桶（聊天面板专有）拆成独立 chunk，首屏只加载核心 UI。
2. **预压缩**：Vite build 时用 `vite-plugin-compression` 预生成 `.gz` 文件，避免运行时压缩的 CPU 开销。
3. **CDN**：将静态资源托管到 CDN，进一步降低下载延迟。
4. **后端生产化**：清理 tsc 类型错误后，用 `node dist/index.js` 替代 `tsx watch`，减少内存占用和启动时间。
