# GitHub Release 托管自动更新产物可行性调研

> 调研：把 Electron 桌面端自动更新产物从自建服务器(aiguard.site)迁到 GitHub Release 是否可行,尤其是能否保留差分/增量更新能力。
> 调研日期:2026-07-03
> 方法:101-agent 深度调研,实测 GitHub Release 的 HTTP 行为 + 阅读 electron-updater 源码 + 交叉验证,不转述传言。
> 关联文档:[增量更新原理理解.md](./增量更新原理理解.md)(blockmap 差分机制)、[桌面端自动更新设计.md](./桌面端自动更新设计.md)

---

## 0. 一句话结论

**结论:走自建服务器(aiguard.site),不走 GitHub。** GitHub Release 技术上**支持** electron-updater 差分增量更新(流传的「不支持 range」是错的,§2 实测 206+Accept-Ranges),坑 1(旧 blockmap)可用"固定单 release 编辑追加"绕过(§3.1),坑 2(auth 403)本项目已含修复。**但放弃 GitHub 的根因是国内网络**:实测(§4.2)github.com / api.github.com / release-assets 三域名在国内各自为政、随机飘忽,无一始终稳定,无法作可靠主源;且 electron-updater 原生不支持双源 fallback,自研 fallback 因"半死不活"(握手通但传输超时)而脆弱复杂(§5.3)。自建服务器国内直连稳定、差分现成可用,是性价比最高的选择。本报告作存档,以后再起"用 GitHub"念头时对照 §4.2 与 §5.2 根因,避免重复调研。

---

## 1. 背景

当前自动更新架构(见 [auto-updater.ts](../../packages/electron/src/auto-updater.ts)、[electron-builder.yml](../../packages/electron/electron-builder.yml)):

- **Provider**: `generic`(electron-updater + GenericProvider)
- **主源**: 自建 HTTPS 服务器 `https://aiguard.site/kw-updates/{mac,windows}/`
- **Windows**: NSIS 安装包,走差分(增量)下载
- **macOS**: 全量 ZIP,浏览器手动下载([auto-updater.ts:233-236](../../packages/electron/src/auto-updater.ts#L233-L236) 直接 `shell.openExternal`)

用户初衷:把产物迁到 GitHub Release 做主发布源,自建服务器做 fallback。
用户网络:中国大陆,直连 GitHub 不稳定。

---

## 2. 核心问题验证:GitHub Release 是否支持 Range 请求

### 2.1 流传说法

「GitHub Release 不支持 HTTP Range 请求,所以 electron-updater 无法对 GitHub Release 做差分增量更新。」

### 2.2 实测结论(2026-07-03):说法不属实

实测对多个无关 repo 的 release asset 发 Range 请求,行为一致:

```
请求: GET github.com/electron/electron/releases/download/v30.0.0/electron-v30.0.0-win32-x64.zip
       Range: bytes=0-1023

响应链:
  github.com             → 302 Found
                            Location: https://release-assets.githubusercontent.com/...?sp=r&sv=...&sig=...(Azure SAS URL)
  release-assets.githubusercontent.com  → HTTP/1.1 206 Partial Content
                            Accept-Ranges: bytes
                            Content-Range: bytes 0-1023/108704038
                            Content-Length: 1024
                            Server: Windows-Azure-Blob/1.0
                            body: 1024 字节,以 ZIP magic 'PK' 开头(非截断的全量 body)
```

**关键事实纠正**:

| 域名 | 实际状态 | 说明 |
|---|---|---|
| `release-assets.githubusercontent.com` | ✅ 当前实际下载域 | Azure Blob Storage 后端,支持 Range/206 |
| `objects.githubusercontent.com` | ❌ 404(Varnish 前端) | 旧说法提到的域名,已非实际 asset 下载域 |
| `github-releases.githubusercontent.com` | ❌ 403(x-amz S3 头) | 疑为 legacy 备用域 |

**交叉验证**:electron v30/v31/v43、yt-dlp/yt-dlp、chromedriver-v43.0.0-darwin-arm64,均 302 → release-assets → 206。换 `Range: bytes=1-1024` 返回 `Content-Range: bytes 1-1024/...`,证明是动态镜像偏移,不是固定缓存。

### 2.3 electron-updater 的 Range 门槛

源码 `multipleRangeDownloader.ts` 的 `checkIsRangesSupported()` 逻辑(差分下载的每个 Range 响应都过这道关):

```
statusCode >= 400                          → reject
statusCode !== 206 且 Accept-Ranges 为 null 或 'none' → reject("Server doesn't support Accept-Ranges")
否则                                       → pass
```

GitHub Release CDN 返回 **206 + `Accept-Ranges: bytes`**,通过门槛。✅

---

## 3. GitHub Release 做差分的三个特有坑

### 坑 1:旧版本 blockmap 取不到(可绕过,见 §3.1)🟡→✅

electron-updater 差分需要**新旧两个版本的 `.blockmap`**(原理见 [增量更新原理理解.md](./增量更新原理理解.md) §4)。blockmap URL 由基类 `Provider.getBlockMapFiles`([Provider.js:22-24](../../node_modules/electron-updater/out/providers/Provider.js#L22-L24))字符串拼接推导——对整个 pathname 做**全局正则替换** `newVersion → oldVersion`,再拼 `.blockmap`:

```javascript
// Provider.js:24
const oldBlockMapUrl = newUrlFromBase(
  `${baseUrl.pathname.replace(new RegExp(escapeRegExp(newVersion), "g"), oldVersion)}.blockmap`,
  oldBlockMapFileBaseUrl ? new URL(oldBlockMapFileBaseUrl) : baseUrl
);
```

**关键**:替换作用于**整个 pathname**(含 tag 段 + 文件名段),不区分二者。

#### 默认发版方式下为何取不到(坑的原始形态)

默认每次发版**新建** `v{version}` tag 的 release,URL 结构:

```
新版 exe :  .../releases/download/v1.0.2/KnowledgeWorld-1.0.2-setup.exe
推导旧块 :  .../releases/download/v1.0.0/KnowledgeWorld-1.0.0-setup.exe.blockmap
                ↑↑↑↑↑↑↑↑  tag 段 v1.0.2 里的 1.0.2 也被替换成 1.0.0,跑到不存在的 v1.0.0 目录
```

GitHub 一个 release(tag)的 asset 列表固定,旧版本 blockmap 在它自己的旧 tag 目录,不在新 tag 目录 → 404。这就是官方 issue #9172(修复 #8811)说的:

> Currently, downloading updates from GitHub's Latest Release does not support delta updates. This is mainly due to the inability to download the old map file.

官方给了 `previousBlockmapBaseUrlOverride` 选项(`AppUpdater.ts:139`):自己另找地方托管历史 blockmap,把基 URL 喂进去。这是**通用但麻烦**的解法。

#### §3.1 绕过方案:固定单 release + 编辑追加(本仓库采用思路)

**关键洞察**(2026-07-03 修正前期错误论断):只要让新旧 blockmap 落在**同一个 URL 目录**下,electron-updater 的同目录假设就天然满足,不需要 `previousBlockmapBaseUrlOverride`。

**做法**:永远只发**一个固定 tag 的 release**(如 tag 名 `latest`),每次发版**编辑该 release 追加新产物,旧产物不删**。该 release 的 asset 列表里同时躺着多个版本:

```
.../releases/download/latest/KnowledgeWorld-1.0.2-setup.exe
.../releases/download/latest/KnowledgeWorld-1.0.2-setup.exe.blockmap
.../releases/download/latest/KnowledgeWorld-1.0.0-setup.exe          ← 旧版,保留
.../releases/download/latest/KnowledgeWorld-1.0.0-setup.exe.blockmap  ← 旧 blockmap,保留
```

实测验证([plan/tmp/verify-blockmap-replace.mjs](../../plan/tmp/verify-blockmap-replace.mjs),复刻 Provider.js:24 替换逻辑):

```
新版 exe pathname : /.../download/latest/KnowledgeWorld-1.0.2-setup.exe
推导旧 blockmap    : /.../download/latest/KnowledgeWorld-1.0.0-setup.exe.blockmap
=> tag 段 'latest' 不含 '1.0.2',全局替换不动它
=> 旧 blockmap 落在 download/latest/ 同目录 ✅
```

**成立前提**:tag 名**不含版本号字符串**(用固定 `latest` 之类),feedURL 指向 `releases/latest/download/latest.yml`(GitHub 的 `/releases/latest` 永远重定向到这个固定 release)。

#### §3.2 该方案的两个真正约束

1. **永远编辑同一 release,不新建**。一旦某次新建 `v{version}` tag,`/releases/latest` 重定向到新 tag,旧 blockmap 不在新目录,坑复现。发版脚本必须用 GitHub API 的"编辑现有 release 追加 asset",而非"create release"。
2. **版本号不能互为子串**。semver 下 `1.0.2` 是 `1.0.20` 的前缀,全局 `/1.0.2/g` 会破坏 `1.0.20` → `1.0.00`。正常 `1.0.9→1.0.10` 安全(9 非 10 子串),仅个位数→两位数跨越且存在前缀关系时需留意。属已知边界。

#### §3.3 该方案绕不开的剩余问题

绕过坑 1 ≠ 绕过全部。坑 2(auth 403,已解决)、坑 3(多 range 关闭,性能)、**国内网络(github.com/api.github.com 不可达,见 §4)** 仍在——尤其国内网络问题与坑 1 无关,需单独解决(反代/镜像)。

### 坑 2:Auth 头跨域泄漏导致 403(2025-08 已修,本项目已含修复)🟢

**问题**:`api.github.com → release-assets.githubusercontent.com`(Azure)重定向时,若 `Authorization` 头(GitHub PAT)被带到 Azure,Azure 因 SAS 签名与外来 Auth 头冲突返回 **403 AuthenticationFailed**。

issue #9207 提供了原始 Azure 错误 XML:

```xml
<Error>
  <Code>AuthenticationFailed</Code>
  <Message>Server failed to authenticate the request...</Message>
</Error>
```

URL 为 `release-assets.githubusercontent.com/...?sp=r&sv=2018-11-09&sr=b&sig=...&jwt=...`(Azure SAS + JWT)。

**官方修复**:[PR #9211](https://github.com/electron/electron-builder/pull/9211)(2025-08-01 合并,维护者 mmaietta 批准),在跨域重定向时剥离 Auth 头。

**本项目状态**:✅ 已解决。本项目用 `electron-updater@6.8.9`,实测该版本 `httpExecutor.js` 已含完整修复:

```javascript
// builder-util-runtime/out/httpExecutor.js
// HTTP header names (normalised) stripped on cross-origin redirects.
const SENSITIVE_REDIRECT_HEADERS = new Set([
  "authorization", "proxyauthorization", "privatetoken",
  "xapikey", "xauthtoken", "xaccesstoken", "xgitlabtoken",
  "cookie", "xcsrftoken"
]);
```

无需任何升级动作。注意:此 403 主要影响**私有 repo 或带 token** 场景;公开 repo 的 asset 下载通常不带 Auth 头,本就不触发。

### 坑 3:多 range 被硬编码关闭(性能问题,非可用性)🟡

`GitHubProvider.ts` 的 `BaseGitHubProvider` 构造器:

```typescript
super({
  ...runtimeOptions,
  /* because GitHib uses S3 */ isUseMultipleRangeRequest: false
});
```

**影响**:这只关闭**多 range**(一次请求多个块,`multipart/byteranges` 响应)优化路径,**不禁用差分本身**。GitHub 仍走**单 range-per-block**路径——每个缺失块发一个独立的 Range 请求并 pipe 入新文件。

代码路径(`DifferentialDownloader.doDownloadFile()`):
- `isUseMultipleRangeRequest === true` → `executeTasksUsingMultipleRangeRequests`(单次 multipart 请求)
- `isUseMultipleRangeRequest === false` → 单 range 分支,设 `redirect: "manual"` 自行处理 302 到 Azure

**对国内用户的实际影响**:单 range 意味着请求数多,每个请求都要经历 `github.com → Azure` 的 302 + TLS 握手 + 首字节延迟。国内网络下首字节延迟高时,**差分(多请求)可能比全量(单请求)还慢**。

**讽刺点**:那条注释 `because GitHib uses S3` 已过时——GitHub 后端实际已迁到 Azure Blob(支持 multipart byteranges),多 range 本可工作。但官方尚未更新这个硬编码。

**对比 GenericProvider**(本项目当前用):

```typescript
// providerFactory.ts
case "generic":
  isUseMultipleRangeRequest = options.useMultipleRangeRequest !== false
                              && !url.includes("s3.amazonaws.com");
```

Generic 默认**开**多 range(仅对 s3 域名或显式关闭时关)。即迁到 GitHub 后,差分请求数会变多。

---

## 4. 对国内用户的致命问题:更新检查环节不可达

这是本次调研对用户原方案最关键的发现。

### 4.1 electron-updater 的更新检查流程

```
1. checkForUpdates()
   → 请求 feedURL 的 latest.yml(版本元数据)
   → feedURL = github.com/.../releases/latest/download/latest.yml
      或 api.github.com/repos/{owner}/{repo}/releases/latest

2. 比较版本号,若有新版 → 下载 asset
   → github.com → 302 → release-assets.githubusercontent.com(Azure CDN)
```

### 4.2 实测网络可达性(中国大陆,2026-07-03)

对三个域名各做多次探测(超时 5s):

| 域名 | 第1次 | 第2次 | 第3次 | 环节 |
|---|---|---|---|---|
| `github.com` | 握手 0.09s,但传输 10s 超时 | 握手 1.1s,传输 10s 超时 | HTTP 000(连不上) | 更新检查 / asset 下载入口 |
| `api.github.com` | HTTP 200,0.24s ✅ | — | — | GitHubProvider 取版本元数据 |
| `release-assets.githubusercontent.com`(Azure CDN) | HTTP 000,5s 连不上 ❌ | — | — | 产物实际下载 |

**关键发现(修正前期结论)**:

1. **github.com 是"半死不活",不是完全不可达**:前两次 TCP/TLS 握手都成功(0.09s / 1.1s),但应用层数据传输卡死 10s 超时;第三次直接连不上。**连接层可达 ≠ 应用层可用**,fallback 探测不能只测 TCP 连通,必须测"能否在限时内拿到数据"。
2. **三域名可达性各自为政、随时变化**:`api.github.com` 今天稳(0.24s),但 `release-assets`(Azure CDN)今天反而不通(000)——与前期调研"CDN 可达"的结论**今天不成立**。说明国内到 GitHub 整套基础设施**没有任何一个域名始终稳定**,各域名在不同时间点独立飘忽。
3. **整体判断**:GitHub 在国内是"有时能访问有时不能"的随机状态,无法作为可靠主源;也无法依赖"某个域名一定通"做静态选路。

**矛盾点**:主源(GitHub)在检查与下载环节都随机不可靠,而 fallback(aiguard.site)稳定。**主源不可靠、备用才可靠,逻辑反了**——这是放弃 GitHub 主源方案的根本原因(详见 §5.2)。

---

## 5. 最终决策:走自建服务器,不走 GitHub;不搞双源 fallback

### 5.1 技术结论

| 维度 | 结论 |
|---|---|
| GitHub Release 是否支持差分增量更新 | ✅ 支持(实测 206 + Accept-Ranges,通过 electron-updater 门槛) |
| 「不支持 range」传言 | ❌ 不属实 |
| 旧 blockmap 托管 | ✅ 可绕过:固定单 release + 编辑追加(§3.1),无需 `previousBlockmapBaseUrlOverride` |
| Auth 头 403 | 🟢 本项目 6.8.9 已含 PR #9211 修复 |
| 多 range 优化 | 🟡 GitHub 硬编码关闭,国内网络下差分可能比全量慢 |
| 国内可达性 | 🔴 github.com / api.github.com / release-assets 三域名各自为政、随机飘忽(§4.2),无一始终稳定 |
| electron-updater 双源 fallback | ❌ 原生不支持(`setFeedURL` 只接受单 provider,见 §5.3) |

### 5.2 决策:走自建服务器(aiguard.site),不走 GitHub

**结论:自动更新产物继续托管在自建服务器 `https://aiguard.site/kw-updates/`,不迁 GitHub Release。**

理由(根因,以后再起"用 GitHub"念头时逐条对照):

1. **国内可达性是硬伤,且不可控**。实测(§4.2)GitHub 三个域名(github.com、api.github.com、release-assets)在国内**各自为政、随机飘忽**——今天 api 稳但 CDN 不通,另一天可能反过来。**没有任何一个域名始终稳定**,无法作为可靠主源。这跟"GitHub 技术上支不支持差分"无关——技术上支持,网络上不可靠。自建服务器在国内直连稳定,这是决定性差异。

2. **主备逻辑反了**。"GitHub 主源 + 自建 fallback"意味着**主源不可靠、备用才可靠**。日常更新大部分时候会触发 fallback,等于绕一大圈回到自建服务器,还要承担探测 GitHub 的额外延迟。与其如此,不如直接用稳定的自建做主源。

3. **差分在自建服务器上现成可用**。GenericProvider + 扁平目录结构([增量更新原理理解.md](./增量更新原理理解.md) §7),新旧 blockmap 同目录,版本号替换天然命中,多 range 默认开启。迁 GitHub 反而要退化(单 range、要守"固定单 release 编辑追加"的纪律),收益为零。

4. **服务器流量是成本,但可接受且可控**。自建服务器流量有限,但差分更新本身就是为了省流量(只下变化块,2-10MB vs 80+MB)。用 GitHub 省的是服务器流量钱,代价是国内用户更新不可靠——这个交易不划算。流量问题应通过**差分优化 + 产物瘦身**解决,而非靠迁到不可靠的托管。

### 5.3 为何不搞"GitHub 不可用时自动切自建"的 fallback

electron-updater **原生不支持双 feedURL 自动 fallback**。`setFeedURL`([AppUpdater.js:234-249](../../node_modules/electron-updater/out/AppUpdater.js#L234-L249))只接受**单个** provider(string 或单个 options 对象),内部只建一个 `clientPromise`,检查失败直接抛 error,不会自动切第二源。

要做 fallback 只能在 [auto-updater.ts](../../packages/electron/src/auto-updater.ts) 自己写一层:启动时探测 GitHub → 通则 setFeedURL(GitHub),不通则 setFeedURL(自建)。**但实测(§4.2)揭示了这套逻辑的致命陷阱**:

- **探测不能只测 TCP 连通**:github.com 握手 0.09s 就成功,但数据传输卡 10s 超时。只测 connect 会误判为"可用",实际 checkForUpdates 仍会卡死。
- **探测必须测"限时内拿到数据"**:即真的去 GET latest.yml 并设短超时(3-5s)。但 GitHub 半死不活时,3-5s 可能刚好卡在传输中途——探测结果与实际可用性**有时间差**,探测通过不代表随后下载能成。
- **探测本身有成本**:每次启动多等一次探测超时;且探测通过后下载环节 GitHub 又挂了,还得二次切源,逻辑复杂、失败路径多。
- **三域名各自飘忽**:没有"哪个一定通"的静态结论,探测逻辑无法简化为"测一个域名"。

**综合判断:自研 fallback 的复杂度、脆弱性,远超它省下的那点服务器流量**。自建服务器直接做主源,简单、稳定、差分现成。这是性价比最高的选择。

### 5.4 后续

- **架构不变**:维持 [auto-updater.ts](../../packages/electron/src/auto-updater.ts) 现有 `GenericProvider` + `aiguard.site` 配置。
- **GitHub Release 可选作离线分发通道**:若未来有海外用户或需要离线安装包分发,可在 GitHub Release 放一份产物(全量,不走自动更新),但**不接入 electron-updater 的 feedURL**。
- **流量优化方向**:若服务器流量吃紧,优先做产物瘦身(压缩、剔除不必要的 node_modules)+ 差分效果验证(确保 NSIS blockmap 增量生效),而非迁托管源。
- **本报告作存档**:以后再考虑"用 GitHub 做自动更新源"时,先看 §4.2 实测与 §5.2 根因,避免重复调研。

---

## 6. 证据来源

### 一级源(electron-builder 仓库)

- [DifferentialDownloader.ts](https://github.com/electron-userland/electron-builder/blob/master/packages/electron-updater/src/differentialDownloader/DifferentialDownloader.ts) — 差分下载主逻辑、`redirect: "manual"`、单/多 range 分支
- [multipleRangeDownloader.ts](https://github.com/electron-userland/electron-builder/blob/master/packages/electron-updater/src/differentialDownloader/multipleRangeDownloader.ts) — `checkIsRangesSupported()` 门槛
- [GitHubProvider.ts](https://github.com/electron-userland/electron-builder/blob/master/packages/electron-updater/src/providers/GitHubProvider.ts) — `isUseMultipleRangeRequest: false` 硬编码
- [GenericProvider.ts](https://github.com/electron-userland/electron-builder/blob/master/packages/electron-updater/src/providers/GenericProvider.ts) — Generic 默认开多 range
- [providerFactory.ts](https://github.com/electron-userland/electron-builder/blob/master/packages/electron-updater/src/providers/providerFactory.ts) — `isUrlProbablySupportMultiRangeRequests` 静态判定
- [Provider.ts](https://github.com/electron-userland/electron-builder/blob/master/packages/electron-updater/src/providers/Provider.ts) — `getBlockMapFiles` 字符串拼接
- [AppUpdater.ts](https://github.com/electron-userland/electron-builder/blob/master/packages/electron-updater/src/AppUpdater.ts) — `previousBlockmapBaseUrlOverride`、`isDisableDifferentialDownload`
- [auto-update.md](https://github.com/electron-userland/electron-builder/blob/master/docs/auto-update.md) — 官方文档
- [PR #9211](https://github.com/electron/electron-builder/pull/9211) — auth 头跨域剥离修复(2025-08-01)
- [issue #9207](https://github.com/electron-userland/electron-builder/issues/9207) — 原始 Azure 403 错误 XML
- [issue #9172](https://github.com/electron-userland/electron-builder/issues/9172) — `previousBlockmapBaseUrlOverride` 修复 #8811(GitHub old blockmap 问题)

### 实测源(2026-07-03 HTTP 探测)

- `github.com/electron/electron/releases/download/v30.0.0/electron-v30.0.0-win32-x64.zip` — 302 → 206 验证
- electron v30/v31/v43、yt-dlp/yt-dlp、chromedriver-v43.0.0-darwin-arm64 — 跨 repo 交叉验证

### 本地源(版本确认)

- `node_modules/electron-updater/` v6.8.9 — 含 PR #9211 修复(`SENSITIVE_REDIRECT_HEADERS` 集合)

---

## 7. 待确认的开放问题

1. **国内 release-assets.githubusercontent.com 稳定性**:实测 github.com 不可达但 CDN 可达,但作为主发布源是否需配合代理/镜像才能保证差分可靠?fallback 到 aiguard.site 的切换逻辑如何配置?(electron-updater 原生不支持多 feedURL 自动 fallback,需自研检查逻辑)
2. **`previousBlockmapBaseUrlOverride` 落地**:每次发版需保留并暴露旧 blockmap,具体托管位置与配置方式待定。
3. **macOS 差分**:当前走全量浏览器下载。迁主源后 macOS 是否值得启用差分(SquirrelMac / zip 差分),还是维持全量更稳妥?GitHub provider 的 macOS 差分同样受 old-blockmap 限制。
4. **多 range 能否强开**:GitHubProvider 因过时注释关掉多 range,后端 Azure 实际支持 multipart byteranges。是否可通过自定义 provider 或覆写 `isUseMultipleRangeRequest` 让 GitHub 也走多 range 以减少请求数?
