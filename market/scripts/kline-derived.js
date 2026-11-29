"use strict";
/**
 * 用历史分时合成日线（K 线命令被服务器拒绝时的替代方案）：
 *   node market/scripts/kline-derived.js 000001 2026-11-20,2026-11-21,2026-11-24
 *
 * 参数：代码 [日期列表，逗号分隔]
 */

const { TdxClient } = require("../src/tdx/client");
const { dailyBarsFromMinutes } = require("../src/tdx/derived");

(async () => {
  const code = process.argv[2] || "000001";
  const dates = (process.argv[3] || "").split(",").map((item) => item.trim()).filter(Boolean);
  if (!dates.length) {
    console.error("请给出日期列表，例如：node market/scripts/kline-derived.js 000001 2026-11-20,2026-11-21");
    process.exit(1);
  }
  const market = code.startsWith("6") ? 1 : 0;
  const client = new TdxClient({ requestTimeout: 10000 });
  try {
    await client.connect();
    console.log("服务器:", client.host);
    const bars = await dailyBarsFromMinutes(client, market, code, dates);
    console.log(`合成日线 ${bars.length} 根:`);
    for (const bar of bars) {
      console.log(`  ${bar.date}  开 ${bar.open}  高 ${bar.high}  低 ${bar.low}  收 ${bar.close}  量 ${bar.vol}  点数 ${bar.points}`);
    }
  } finally {
    await client.close();
  }
})();
