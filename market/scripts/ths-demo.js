"use strict";
/**
 * 同花顺侧示例：node market/scripts/ths-demo.js [代码]
 *
 * 展示三段能力：
 * 1) 端点发现（PC 通道结构 + 候选端点可达性）
 * 2) TCP 帧层（连接 App 通道，发送一个探测帧并打印原始响应）
 * 3) HTTP 兜底（日线 + 分时，立即可用的数据）
 */

const { ThsClient, probeThs } = require("../src/ths/client");
const thsHttp = require("../src/ths/http-quote");

(async () => {
  const code = process.argv[2] || "600519";

  console.log("== 1) 端点发现 ==");
  const ths = await probeThs({ maxEndpoints: 6 });
  console.log("PC 通道:", ths.pcChannel);
  for (const item of ths.probes) {
    console.log(`  ${item.host}:${item.port} [${item.channel}] ${item.reachable ? "可达 " + item.ms + "ms" : "不可达 " + item.error}`);
  }

  console.log("\n== 2) TCP 帧层（App 通道探测）==");
  const client = new ThsClient({ host: "mobi2.hexin.cn", port: 9528, responseTimeout: 3000 });
  try {
    await client.connect();
    const result = await client.rawExchange({ id: 8888, type: 0 }, Buffer.alloc(0), { timeout: 3000 });
    console.log(JSON.stringify(result, null, 2).slice(0, 1200));
  } catch (error) {
    console.log("TCP 探测失败:", error.message);
  } finally {
    await client.close();
  }

  console.log("\n== 3) HTTP 兜底（立即可用）==");
  const kline = await thsHttp.fetchDailyKline(code);
  console.log(`日线: ${kline.name} ${kline.bars.length} 条，最后 3 条:`, kline.bars.slice(-3));
  const minute = await thsHttp.fetchMinuteTime(code);
  console.log(`分时: ${minute.date} ${minute.points.length} 点，最后 2 点:`, minute.points.slice(-2));
})();
