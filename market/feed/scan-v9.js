"use strict";
/**
 * 原始三级筛选的 TDX 复刻：先选板块（指数），再个股。
 *   板块层：长期趋势（指数>MA21 且 MA5 向上）+ 昨日上涨 + 今日 09:35 涨幅全市场前 5
 *   个股层：长期趋势（MA5>MA10>MA21 且收盘>MA60）
 *           昨日趋势（昨日涨幅，创业板/科创板÷2 归一主板，>=7）
 *           当日 09:35 确认（09:35 涨幅>=4%、09:35-09:33>=-3、09:35 未封板、板块内前 5）
 * 用法: node market/feed/scan-v9.js --date 20261207
 */
const fs = require("node:fs");
const path = require("node:path");
const ROOT = path.join(__dirname, "..", "..");
const FEED = path.join(ROOT, "data", "tdx-feed");
const blocks = require(path.join(ROOT, "data", "tdx-blocks.json"));
const arg = (n, d) => { const i = process.argv.indexOf(n); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : d; };
const DATE = arg("--date", "");
const CFG = { pd1ChgMin: 7, chg0935Min: 4, deltaMin: -3, blockRankMax: 5, stockRankMax: 5, minBlockTrendDays: 21 };

const daily = JSON.parse(fs.readFileSync(path.join(FEED, "daily-" + DATE + ".json"), "utf8"));
const minute = JSON.parse(fs.readFileSync(path.join(FEED, "minute-" + DATE + ".json"), "utf8"));
const names = JSON.parse(fs.readFileSync(path.join(FEED, "names.json"), "utf8")).names;
const limitPct = (code) => (/^(30|68)/.test(code) ? 20 : 10);
const limitPrice = (prev, pct) => Math.round(prev * (1 + pct / 100) * 100) / 100;
const chg = (a, b) => (b > 0 ? (a / b - 1) * 100 : null);

function blockMetrics(blk) {
  const members = (blk.members || []).filter((c) => daily.codes[c]);
  if (members.length < 5) return null;
  const n = daily.dates.length;
  const idx = [];
  for (let t = 0; t < n; t += 1) {
    const rets = [];
    for (const c of members) {
      const cl = daily.codes[c].closes60;
      const a = cl[t - 1], b = cl[t];
      if (a > 0 && b > 0) rets.push(b / a - 1);
    }
    const r = rets.length ? rets.reduce((x, y) => x + y, 0) / rets.length : 0;
    idx.push(t === 0 ? 100 : idx[t - 1] * (1 + r));
  }
  const last = idx.length - 1;
  const ma5 = idx.slice(-5).reduce((a, b) => a + b, 0) / 5;
  const ma5Prev = idx.slice(-6, -1).reduce((a, b) => a + b, 0) / 5;
  const ma21 = idx.slice(-21).reduce((a, b) => a + b, 0) / 21;
  const yChg = (idx[last - 1] / idx[last - 2] - 1) * 100;   // 昨日
  const t0935 = [];
  for (const c of members) {
    const pts = minute.codes[c];
    const pc = daily.codes[c].prevClose;
    if (pts && pts.length > 4 && pc > 0) t0935.push((pts[4][0] / pc - 1) * 100);
  }
  const chg0935 = t0935.length ? t0935.reduce((a, b) => a + b, 0) / t0935.length : null;
  return { name: blk.name, type: blk.type || "概念", members, ma5, ma5Prev, ma21, yChg, chg0935, trendOk: idx[last] > ma21 && ma5 > ma5Prev };
}

function main() {
  const all = [];
  for (const blk of blocks.concept) { const m = blockMetrics(blk); if (m) { m.type = "概念"; all.push(m); } }
  for (const blk of (blocks.industry.blocks || [])) { const m = blockMetrics(blk); if (m) { m.type = "行业"; all.push(m); } }
  const qualified = all.filter((b) => b.trendOk && b.yChg > 0 && b.chg0935 !== null).sort((a, b) => b.chg0935 - a.chg0935);
  const topBlocks = qualified.slice(0, CFG.blockRankMax);
  console.log("=== " + DATE + " 板块层：候选 " + qualified.length + " 个，取前 " + topBlocks.length);
  for (const [i, b] of topBlocks.entries()) console.log(["#" + (i + 1), b.name, b.type, "09:35 " + b.chg0935.toFixed(2) + "%", "昨日 " + b.yChg.toFixed(2) + "%", "趋势OK"].join(" "));

  const hits = [];
  for (const [bi, b] of topBlocks.entries()) {
    const ranked = [];
    for (const c of b.members) {
      const d = daily.codes[c];
      const pts = minute.codes[c];
      if (!pts || pts.length < 5) continue;
      const pre = d.prevClose;
      const c0935 = chg(pts[4][0], pre);
      const c0933 = chg(pts[2][0], pre);
      if (c0935 === null || c0933 === null) continue;
      ranked.push({ c, c0935 });
    }
    ranked.sort((a, x) => x.c0935 - a.c0935);
    const rankMap = new Map(ranked.map((r, i) => [r.c, i + 1]));
    for (const c of b.members) {
      const d = daily.codes[c];
      const pts = minute.codes[c];
      if (!pts || pts.length < 5) continue;
      const pre = d.prevClose;
      const c0935 = chg(pts[4][0], pre);
      const c0933 = chg(pts[2][0], pre);
      const delta = c0935 - c0933;
      const lp = limitPrice(pre, limitPct(c));
      const sealed0935 = pts[4][0] >= lp - 0.001;
      const isMain = /^(60|00)/.test(c);
      const cl = d.closes60;
      const yChg = chg(cl[cl.length - 2], cl[cl.length - 3]);
      const yNorm = isMain ? yChg : yChg / 2;
      const longTrend = d.close > d.ma21 && d.ma5 > d.ma10;
      const rank = rankMap.get(c) || 9999;
      const passed = longTrend && yNorm >= CFG.pd1ChgMin && c0935 >= CFG.chg0935Min && delta >= CFG.deltaMin && rank <= CFG.stockRankMax;
      if (!passed) continue;
      hits.push({ status: sealed0935 ? "观望(已封)" : "可买", block: b.name, blockRank: bi + 1, blockChg0935: +b.chg0935.toFixed(2), code: c, name: names[c] || "",
        chg0935: +c0935.toFixed(2), delta: +delta.toFixed(2), rankInBlock: rank, yChg: +yChg.toFixed(2), yNorm: +yNorm.toFixed(2),
        longTrend, price: pts[4][0], limitPrice: lp, sealed0935 });
    }
  }
  const seen = new Set();
  const uniq = [];
  for (const h of hits.sort((a, b) => a.blockRank - b.blockRank || a.rankInBlock - b.rankInBlock)) {
    if (seen.has(h.code)) continue;
    seen.add(h.code);
    uniq.push(h);
  }
  hits.splice(0, hits.length, ...uniq);
  const buy = hits.filter((h) => h.status === "可买");
  console.log("=== 个股层命中 " + hits.length + "（去重后），可买 " + buy.length + " / 观望 " + (hits.length - buy.length));
  for (const h of hits) console.log(["[板块#" + h.blockRank + "]", h.block, "| " + h.code, h.name, "09:35 " + h.chg0935 + "%", "Δ" + h.delta + "%", "昨日 " + h.yChg + "%(归一" + h.yNorm + ")", "板块内#" + h.rankInBlock, "买价" + h.price].join(" "));
  fs.writeFileSync(path.join(FEED, "scan-v9-" + DATE + ".json"), JSON.stringify({ date: DATE, blocks: topBlocks.map((b) => ({ name: b.name, type: b.type, chg0935: +b.chg0935.toFixed(2), yChg: +b.yChg.toFixed(2) })), hits }, null, 2));
  console.log("saved", path.join(FEED, "scan-v9-" + DATE + ".json"));
}
main();

