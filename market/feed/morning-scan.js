"use strict";
/**
 * 交易日 09:35 后自动执行：同步日线+今日分钟线 → 跑原始三级筛选（板块→个股）。
 * 用法: node market/feed/morning-scan.js [--date 20261208]
 * 非交易日/数据未更新时打印提示并以 0 退出。
 */
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const ROOT = path.join(__dirname, "..", "..");
const FEED = path.join(ROOT, "data", "tdx-feed");
const arg = (n, d) => { const i = process.argv.indexOf(n); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : d; };
const today = arg("--date", new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" }).replace(/-/g, ""));

function run(args, env) {
  console.log("> node " + args.join(" "));
  execFileSync(process.execPath, args, { cwd: ROOT, stdio: "inherit", env: Object.assign({}, process.env, env || {}) });
}

console.log("=== 09:35 策略筛选", today, "===");
run(["market/feed/tdx-feed.js", "sync", "--date", today, "--concurrency", "10", "--resume"]);
const dailyFile = path.join(FEED, "daily-" + today + ".json");
if (!fs.existsSync(dailyFile)) {
  console.log("[跳过] " + today + " 无当日行情（非交易日，或行情尚未更新）");
  process.exit(0);
}
run(["market/feed/tdx-feed.js", "minute", "--date", today, "--concurrency", "10"], { MINUTE_MIN_POINTS: "5" });
const mf = path.join(FEED, "minute-" + today + ".json");
if (!fs.existsSync(mf)) { console.log("[跳过] 无分钟数据"); process.exit(0); }
const mj = JSON.parse(fs.readFileSync(mf, "utf8"));
if (mj.count < 100) { console.log("[警告] 仅 " + mj.count + " 只股票有分钟数据，可能行情尚未到 09:35"); }
run(["market/feed/scan-v9.js", "--date", today]);
console.log("=== 完成 ===");

