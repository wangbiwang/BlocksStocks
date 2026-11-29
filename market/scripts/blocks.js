"use strict";
/**
 * 板块数据导出：行业（TDXNHY + tdxhy.cfg）、概念（block_gn.dat）、风格（block_fg.dat）、指数成分（block_zs.dat）。
 *
 * 用法：
 *   node market/scripts/blocks.js
 *   TDX_HOME=D:/new_tdx64 node market/scripts/blocks.js
 *   KOUT=/tmp/blocks.json KIDX=1 node market/scripts/blocks.js   # 附带 881xxx 行业指数代码
 *
 * 输出结构：
 *   { fetchedAt, source, industry:{treeSize,mappedStocks,blocks:[{code,name,level,parent,indexCode,members}]},
 *     concept:[{name,count,members}], style:[...], index:[...] }
 */
const fs = require("node:fs");
const path = require("node:path");
const ROOT = path.join(__dirname, "..", "..");
const OUT = process.env.KOUT ? path.resolve(process.env.KOUT) : path.join(ROOT, "data", "tdx-blocks.json");
const TDX_HOME = process.env.TDX_HOME || "D:/new_tdx64";
const WITH_INDEX = process.env.KIDX === "1";

const M = require(path.join(ROOT, "market", "src"));
const T = require(path.join(ROOT, "market", "src", "tdx", "taxonomy"));

function slim(blocks) {
  return blocks.map((b) => ({ name: b.name, count: b.count, members: b.codes }));
}

(async () => {
  const client = new M.TdxClient({ requestTimeout: 25000 });
  const result = { fetchedAt: new Date().toISOString(), source: "tdx-7709 + incon.dat" };
  try {
    await client.connect();
    console.log("已连接:", client.host);

    for (const pair of [["concept", "block_gn.dat"], ["style", "block_fg.dat"], ["index", "block_zs.dat"]]) {
      const key = pair[0], file = pair[1];
      const res = await client.getBlockList(file);
      result[key] = slim(res.blocks);
      const members = res.blocks.reduce((a, b) => a + b.codes.length, 0);
      console.log(key.padEnd(8), file, res.blocks.length + " 个板块", members + " 条成员");
    }

    const hyRes = await client.downloadBlockFile("tdxhy.cfg");
    const stocks = T.parseStockIndustry(hyRes.buffer);
    const inconPath = path.join(TDX_HOME, "incon.dat");
    if (!fs.existsSync(inconPath)) throw new Error("找不到 " + inconPath + "（可用 TDX_HOME 指定安装目录）");
    const tree = T.parseIndustryTree(fs.readFileSync(inconPath));

    let indices = [];
    if (WITH_INDEX) {
      for (let page = 0; page < 30; page += 1) {
        const list = await client.getSecurityList(M.Market.SH, page * 1000);
        for (const s of list) if (/^881\d{3}$/.test(s.code)) indices.push({ code: s.code, name: s.name });
        if (list.length < 1000) break;
      }
    }
    const built = T.buildIndustryBlocks(tree, stocks, { indices });
    result.industry = { treeSize: tree.size, mappedStocks: built.mappedStocks, blocks: built.blocks };
    console.log("industry tdxhy.cfg", stocks.length + " 只股票 → " + built.mappedStocks + " 只落入 " + tree.size + " 个行业节点");
  } finally {
    await client.close();
  }

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(result));
  const summary = {
    out: OUT,
    MB: +(fs.statSync(OUT).size / 1048576).toFixed(2),
    industryNodes: result.industry.treeSize,
    conceptBlocks: result.concept.length,
    styleBlocks: result.style.length,
    indexBlocks: result.index.length,
  };
  console.log("输出", JSON.stringify(summary));
})().catch((e) => { console.error("失败:", e.message); process.exit(1); });
