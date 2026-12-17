/**
 * run-record-batch.mjs — 分批录制抽样用例（每批 N 个，跑完停下，便于续跑）。
 *
 * 为什么要分批：每个用例是一个真实 LLM 回合（含推理模型，约 2-3 分钟），
 * 40 个一次跑完要 1-2 小时，且中途失败会丢整批。分批后每批独立、可续。
 *
 * 用法：node --import tsx packages/backend/scripts/run-record-batch.mjs [--size 6] [--from 0]
 */
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const backendRoot = path.resolve(__dirname, "..");

const args = process.argv.slice(2);
const getArg = (f, d) => { const i = args.indexOf(f); return i >= 0 && args[i + 1] ? Number(args[i + 1]) : d; };
const SIZE = getArg("--size", 6);
const FROM = getArg("--from", 0);

const casesDir = path.join(backendRoot, "src", "test-cases");
const indexFiles = fs.readdirSync(casesDir).filter((f) => /^_prereq-sample-index-\d+\.json$/.test(f)).sort();
const all = indexFiles.flatMap((f) => JSON.parse(fs.readFileSync(path.join(casesDir, f), "utf8")));

/** 已录制 = 该 case 目录下有 recorded-responses.json */
const hasRecording = (id) => fs.existsSync(path.join(casesDir, id, "recorded-responses.json"));

const pending = all.filter((c) => !hasRecording(c.id));
console.log(`抽样用例共 ${all.length}，已录制 ${all.length - pending.length}，待录制 ${pending.length}`);

const batch = pending.slice(FROM, FROM + SIZE);
if (batch.length === 0) { console.log("本批为空，全部已录制"); process.exit(0); }

// 只跑本批：把 case id 通过测试名过滤（node --test --test-name-pattern 支持正则）
const pattern = batch.map((c) => c.id.replace(/-/g, "\\-")).join("|");
console.log(`\n本批 ${batch.length} 个:\n${batch.map((c) => "  " + c.id).join("\n")}\n`);

const nodeBin = process.execPath;
const child = spawn(
  nodeBin,
  ["--import", "tsx", "--test", "--test-name-pattern", pattern, "src/test-real/prereq-sample-real.test.ts"],
  {
    cwd: backendRoot,
    stdio: "inherit",
    env: { ...process.env, TEST_REAL_MODE: "force-real-and-record" },
  },
);
child.on("exit", (code) => {
  const done = all.filter((c) => hasRecording(c.id)).length;
  console.log(`\n本批结束（exit ${code}）。累计已录制 ${done} / ${all.length}`);
  if (done < all.length) console.log(`继续下一批: node --import tsx scripts/run-record-batch.mjs --size ${SIZE}`);
});
