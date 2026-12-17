#!/usr/bin/env node
/**
 * scripts/perf-multi-map.mjs — E09 大规模读图测量入口（手动跑）。
 *
 * 流程：确认后端 3001（没有就自己起一个跑完即停）→ playwright -c perf.config.ts
 * 跑 multi-map-e09-perf.spec.ts（5 次中位数）→ 结果 JSON 落 plan/tmp/perf-e09-*.json。
 * 数字仅属本样本（机器/版本/数据量），取中位数，不做阈值门禁。
 *
 * 用法：node scripts/perf-multi-map.mjs
 * 环境：合规 Node v20.19.1（测数与版本相关，非 v20 会告警但继续）。
 */
import { spawn, execSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const BACKEND_PORT = process.env.BACKEND_PORT ?? "3001";
const HEALTH = `http://127.0.0.1:${BACKEND_PORT}/api/health`;

if (!process.version.startsWith("v20.")) {
  console.warn(`[perf] WARN: 当前 Node ${process.version}，测数建议 v20.19.1 下跑（与打包态一致）。`);
}

async function backendHealthy() {
  try {
    const res = await fetch(HEALTH);
    return res.ok;
  } catch {
    return false;
  }
}

async function waitHealthy(timeoutMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (await backendHealthy()) return true;
    await new Promise((r) => setTimeout(r, 2000));
  }
  return false;
}

function run(cmd, args, opts) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: "inherit", ...opts });
    child.on("error", reject);
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

const outPath = path.join(ROOT, "plan", "tmp", `perf-e09-${Date.now()}.json`);
console.log(`[perf] 结果将写入 ${outPath}`);

let ownedBackend = null;
async function killOwnedBackend() {
  if (!ownedBackend) return;
  console.log("[perf] 停 scoped 后端。");
  try {
    if (process.platform === "win32") {
      execSync(`taskkill /pid ${ownedBackend.pid} /T /F`, { stdio: "ignore" });
    } else {
      ownedBackend.kill("SIGTERM");
    }
  } catch {
    // 进程已退出则忽略
  } finally {
    ownedBackend = null;
  }
  // 验证端口释放；taskkill 偶发只杀掉 cmd 壳留下 node 孤儿，此时按端口补杀。
  for (let i = 0; i < 5; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    if (!(await backendHealthy())) return;
  }
  console.warn("[perf] WARN: 3001 仍被占用，按端口补杀。");
  try {
    if (process.platform === "win32") {
      const out = execSync(`netstat -ano -p tcp`, { encoding: "utf-8" });
      for (const line of out.split("\n")) {
        const m = /127\.0\.0\.1:3001\s+\S+\s+LISTENING\s+(\d+)/.exec(line) ??
          /\[::\]:3001\s+\S+\s+LISTENING\s+(\d+)/.exec(line);
        if (m) execSync(`taskkill /pid ${m[1]} /T /F`, { stdio: "ignore" });
      }
    }
  } catch {
    // 补杀失败则留给用户手动处理
  }
}
if (!(await backendHealthy())) {
  console.log("[perf] 后端 3001 未起，拉起 scoped 后端（跑完即停；请保证 PATH 首位是 v20）…");
  ownedBackend = spawn("npm", ["run", "dev"], {
    cwd: path.join(ROOT, "packages", "backend"),
    env: { ...process.env, BACKEND_PORT },
    stdio: "ignore",
    shell: true,
  });
  if (!(await waitHealthy(120000))) {
    console.error("[perf] 后端 120s 未就绪，退出。");
    killOwnedBackend();
    process.exit(1);
  }
} else {
  console.log("[perf] 复用已起的后端 3001。");
}

try {
  const nodeBin = process.execPath;
  const code = await run(
    nodeBin,
    [path.join(ROOT, "node_modules", "playwright", "cli.js"), "test", "-c", "perf.config.ts", "--reporter=line"],
    {
      cwd: path.join(ROOT, "packages", "frontend"),
      env: {
        ...process.env,
        CODEBUDDY_SAFE_DELETE_ENABLED: "0",
        PLAYWRIGHT_BROWSERS_PATH: path.join(ROOT, "vendor", "ms-playwright"),
        KW_PERF_OUT: outPath,
      },
    },
  );
  console.log(`[perf] 完成，退出码 ${code}。`);
  await killOwnedBackend();
  process.exit(code);
} finally {
  await killOwnedBackend();
}
