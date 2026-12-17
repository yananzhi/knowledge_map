# AIGuard 自动更新系统 — 逆向分析报告

> 来源项目：AIGuard（Android 客户端）+ AIGuardServer（Go 服务端）
> 分析日期：2026-06-22

---

## 1. 系统架构总览

AIGuard 的自动更新系统采用**客户端主动查询、多源下载、安全校验**的经典模式，分为三个独立角色：

```
┌──────────────┐     GET /api/v1/get_app_version      ┌──────────────┐
│              │ ──────────────────────────────────────► │              │
│  Android App │     (HMAC-SHA256 签名认证)             │  Meta Server │
│  (aiguard)   │                                       │  (Go)        │
│              │ ◄──────────────────────────────────── │              │
└──────┬───────┘     { version_name, md5,              └──────────────┘
       │              download_urls, description, force }
       │
       │ 随机选一个 downloadUrl
       ▼
┌──────────────┐
│  Download    │
│  Server(s)   │   静态文件服务，只提供 .apk 文件下载
│  (独立部署)  │
└──────────────┘
```

**关键设计决策**：版本清单服务器（Meta Server）和 APK 下载服务器是**解耦**的。Meta Server 只返回元数据，APK 文件由一个或多个独立的静态文件服务器提供。

---

## 2. 服务端设计

### 2.1 版本配置文件 (`conf/app_version`)

纯 JSON 静态文件，Meta Server 启动时加载，每次请求时 reload（热更新无需重启）。

```json
{
  "version_name": "1.0.2",
  "md5": "6f1b7c16821e32d4f7179b900441b24a",
  "download_urls": [
    "https://jihulab.com/your-account/aiguard_release/-/raw/main/aiguard_v1.0.2.apk?ref_type=heads"
  ],
  "description": "",
  "force": false
}
```

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `version_name` | string | ✅ | 语义化版本号，格式 X.Y.Z |
| `md5` | string | ✅ | APK 文件的 MD5 校验值 |
| `download_urls` | string[] | ✅ | 下载链接数组，客户端随机选择一个 |
| `description` | string | ✅ | 更新描述/日志，支持 `\n` 换行 |
| `force` | boolean | ✅ | 是否强制更新 |

### 2.2 版本管理器 (`AppVersionManager`)

- **线程安全**：`sync.RWMutex` 保护读写
- **深拷贝返回**：`GetVersion()` 返回副本，防止外部修改内部状态
- **热加载**：`Reload()` 方法重新读取文件，无需重启服务
- **验证**：加载时检查 `version_name`、`download_urls`、`md5` 三个必填字段
- **未配置容错**：文件不存在时 `version` 为 `nil`，API 返回 `{"data": {}}`

### 2.3 HTTP 端点

**路由**：`GET /api/v1/get_app_version`（仅在 Meta Server 模式下注册）

**认证**：HMAC-SHA256 签名验证（与其他 API 共享同一套签名机制）

请求头：
```
X-App-UUID: <设备唯一标识>
X-Signature: <Base64编码的HMAC-SHA256签名>
X-Timestamp: <Unix时间戳>
X-Nonce: <随机字符串>
```

签名计算方式：
```
dataToSign = path + ":" + timestamp + ":" + nonce + ":" + payload
signature = HMAC-SHA256(dataToSign, appSecret)
signatureBase64 = Base64Encode(signature)
```

其中 `appSecret` 硬编码在服务端 `http_server.go` 中：`"R4nd0mS3cr3tK3yF0rHMAC256Auth"`

**成功响应** (HTTP 200)：
```json
{
  "code": 200,
  "msg": "success",
  "data": {
    "version_name": "1.0.2",
    "md5": "6f1b7c16821e32d4f7179b900441b24a",
    "download_urls": ["https://..."],
    "description": "",
    "force": false
  }
}
```

**未配置响应** (HTTP 200)：
```json
{
  "code": 200,
  "msg": "success",
  "data": {}
}
```

### 2.4 下载服务器 (`download_server.go`)

独立 HTTP 服务，专门提供 APK 文件下载，安全措施：
- 只允许 `.apk` 文件扩展名
- 防止目录遍历（拒绝 `..` 和 `/`）
- 验证文件路径在允许目录内
- 设置 `Content-Type: application/vnd.android.package-archive`
- 设置 `Content-Disposition: attachment`

### 2.5 部署脚本 (`deploy_app_release.sh`)

自动化发布流程：
1. 扫描 `client_app_release/` 目录找到最新 APK
2. 从文件名提取版本号（`aiguard_v1.0.2.apk` → `1.0.2`）
3. 检查远程版本号，决定是否需要更新
4. 计算 APK 的 MD5 值
5. 生成 `app_version` JSON 配置（含 JihuLab 下载链接）
6. SCP 配置文件到远程 Meta Server 的 `conf/` 目录
7. 当前配置为使用外部下载链接（JihuLab），不上传 APK 到自建下载服务器

---

## 3. 客户端设计

### 3.1 核心组件

| 组件 | 职责 |
|---|---|
| `UpdateChecker` | 网络请求 + 版本比对，供 Worker 和 UI 线程复用 |
| `UpdateInfo` (data class) | 服务端响应的数据结构 |
| `DailyUpdateCheckWorker` | WorkManager 后台定时检查（每 12 小时） |
| `DownloadService` | APK 下载 + MD5 校验 + 触发安装 |
| `SignatureGenerator` | HMAC-SHA256 签名生成 |
| `AIGuardKeyStore` | 存储服务器地址、密钥等配置 |

### 3.2 更新检查流程 (`UpdateChecker`)

```
1. 从 AIGuardKeyStore 获取 Meta Server 地址
2. 构造签名请求：
   - UUID: 设备唯一标识
   - Timestamp: 当前 Unix 时间戳
   - Nonce: UUID 随机字符串
   - Signature: HMAC-SHA256(path:timestamp:nonce:payload, secretKey)
3. 发送 GET 请求到 /api/v1/get_app_version
4. 解析 ServerResponse<UpdateInfo> 结构
5. 调用 compareVersions() 比对版本号
```

### 3.3 版本比对算法

语义化版本比较（X.Y.Z 格式）：
```java
private int compareVersions(String v1, String v2) {
    String[] parts1 = v1.split("\\.");
    String[] parts2 = v2.split("\\.");
    int length = Math.max(parts1.length, parts2.length);
    for (int i = 0; i < length; i++) {
        int num1 = i < parts1.length ? Integer.parseInt(parts1[i]) : 0;
        int num2 = i < parts2.length ? Integer.parseInt(parts2[i]) : 0;
        if (num1 < num2) return -1;
        if (num1 > num2) return 1;
    }
    return 0;
}
```

特点：
- 正确处理不同长度的版本号（如 `1.0` vs `1.0.0`）
- 按位数值比较，不会出现字符串比较的 `1.10 < 1.2` 问题

### 3.4 两种检查触发方式

#### 后台定时检查 (`DailyUpdateCheckWorker`)

- **调度**：WorkManager `PeriodicWorkRequest`，每 12 小时执行一次
- **策略**：`ExistingPeriodicWorkPolicy.KEEP`（不重置计时器）
- **约束**：需要网络连接 (`NetworkType.CONNECTED`)
- **结果处理**：
  - 有新版本 → 显示系统通知（Notification），点击跳转设置页并打开更新对话框
  - 无新版本 → 静默退出
  - 检查失败 → `Result.retry()`（WorkManager 自动重试）

#### 手动检查 (`SettingsActivity`)

- **触发**：设置页"检查更新"按钮
- **反馈**：
  - 检查中 → Toast "正在检查更新..."
  - 有新版本 → AlertDialog 显示更新描述 + "立即更新"/"稍后" 按钮
  - 无新版本 → Toast "当前已是最新版本"
  - 检查失败 → Toast "检查更新失败"

### 3.5 下载与安装流程 (`DownloadService`)

```
1. 用户点击"立即更新"
2. 从 downloadUrls 中随机选一个 URL
3. 启动 DownloadService
4. 清理旧 APK 文件（同版本号）
5. 使用 Android DownloadManager 下载
6. 下载完成 BroadcastReceiver 触发
7. 检查下载状态
8. MD5 校验（如果服务端提供了 md5）
9. 调用 FileProvider + Intent 安装 APK
```

**关键细节**：
- 使用系统 DownloadManager（显示系统通知、断点续传）
- 文件命名：`aiguard_{versionName}.apk`
- MD5 校验是**可选的**：如果 `expectedMd5` 为空则跳过
- FileProvider 处理 Android 7.0+ 的文件 URI 权限

### 3.6 安全设计

| 层面 | 措施 |
|---|---|
| 通信安全 | HMAC-SHA256 签名认证，防篡改、防重放 |
| 完整性 | APK 文件 MD5 校验 |
| 密钥管理 | HMAC 密钥存储在 Android KeyStore（TEE） |
| 下载安全 | 随机选择多源，避免单点故障 |

### 3.7 强制更新

`UpdateInfo.force` 字段控制，但**当前实现未使用**。`showUpdateDialog` 始终显示"稍后"按钮，未根据 `force` 字段禁用跳过。

---

## 4. 设计模式总结

| 模式 | AIGuard 实现 |
|---|---|
| 版本查询 | 客户端主动轮询（每 12h + 手动） |
| 版本存储 | 服务端静态 JSON 文件 |
| 认证 | HMAC-SHA256 签名 |
| 下载 | 多源随机选择，系统 DownloadManager |
| 完整性 | MD5 校验 |
| 安装 | 系统安装接口 |
| 热更新 | 每次请求时 Reload 配置文件 |
| 部署 | 自动化脚本（MD5 计算 + 配置生成 + SCP 上传） |
| 强制更新 | 字段已预留，未完整实现 |
| 降级保护 | 无（不检查服务端版本 < 本地版本的情况） |

---

## 5. AIGuard 方案的优缺点

### 优点

1. **简单可靠**：静态 JSON 配置，无数据库依赖，运维成本低
2. **多源下载**：`download_urls` 数组提供冗余，避免单点故障
3. **安全认证**：HMAC-SHA256 签名 + MD5 校验双层保护
4. **热更新**：修改配置文件后无需重启服务
5. **自动化部署**：一键脚本完成 MD5 计算 + 配置生成 + 上传

### 缺点 / 待改进

1. **强制更新未完整实现**：`force` 字段存在但 UI 未处理
2. **无增量更新**：每次全量下载 APK，大文件场景下效率低
3. **无下载断点续传**（自有下载逻辑层面）：虽然用了系统 DownloadManager，但如果换成自定义下载则需自己实现
4. **无灰度发布**：所有用户看到同一版本
5. **密钥硬编码**：`appSecret` 硬编码在源码中，安全性依赖客户端混淆
6. **无版本回滚**：只能向前更新
7. **无下载进度回调**：用户只能看系统通知，App 内无进度条
