"use strict";
/**
 * 取数示例：node market/scripts/demo.js [代码] [市场0/1]
 * 例：node market/scripts/demo.js 000001 0
 */

const { TdxClient } = require("../src/tdx/client");
const { MARKET } = require("../src/tdx/protocol");

(async () => {
  const code = process.argv[2] || "000001";
  const market = process.argv[3] === undefined ? (code.startsWith("6") ? 1 : 0) : Number(process.argv[3]);
  const client = new TdxClient({ requestTimeout: 10000 });
  try {
    await client.connect();
    console.log("服务器:", client.host, "\n");

    const list = await client.getSecurityList(market, 0);
    const hit = list.find((item) => item.code === code) || (await client.findSecurity(market, code, { maxPages: 40 }));
    console.log(
      "证券列表首页:", list.length, "条；",
      hit ? `命中 ${code} ${hit.name}（前收 ${hit.preClose}，价格单位=元/点）` : `未命中 ${code}`
    );

    const minute = await client.getMinuteTimeData(market, code);
    console.log("今日分时:", minute.length, "点；最新", minute.length ? `${minute[minute.length - 1].price} / 量 ${minute[minute.length - 1].vol}` : "-");

    try {
      const bars = await client.getSecurityBars(9, market, code, 0, 5);
      console.log("日 K 线:", bars.length, "条", bars.map((bar) => `${bar.date} ${bar.close}`).join(" | "));
    } catch (error) {
      console.log("日 K 线: 不可用 ->", error.code || error.name, error.message.slice(0, 130));
    }
  } finally {
    await client.close();
  }
})();
