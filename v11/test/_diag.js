/* 诊断 v11 板块层与个股层各条件的通过率 */
'use strict';
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const engine = require('../backtest/engine');
const BS = require('../strategy/block');
const SS = require('../strategy/stock');
const config = require('../config');

const { blockPanel, stockPanel, members } = engine.load();
const ctx = BS.buildBlockContext(blockPanel);
const { dates, T, N } = ctx;

console.log('=== A. 板块层：各模式每日入选数 ===');
const modes = Object.keys(config.block.modes);
for (const m of modes) {
  const cfg = config.block.modes[m];
  const per = [];
  const condAcc = {}; let cells = 0;
  for (let i = 61; i < T - 6; i++) {
    const f = BS.blockFeatures(ctx, i);
    const { list } = BS.evaluateBlocks(ctx, i, cfg, f);
    let c = 0;
    for (const rec of list) {
      cells++;
      for (const k in rec.checks) condAcc[k] = (condAcc[k] || 0) + (rec.checks[k] === true ? 1 : 0);
      if (Object.values(rec.checks).every(Boolean)) c++;
    }
    per.push(c);
  }
  per.sort((a, b) => a - b);
  const mean = per.reduce((a, b) => a + b, 0) / per.length;
  console.log(`\n[${m}] 每日入选 中位 ${per[Math.floor(per.length / 2)]}  均值 ${mean.toFixed(1)}  最大 ${per[per.length - 1]}`);
  if (mean > 0.05) console.log('   条件通过率: ' + Object.keys(condAcc).map((k) => `${k}=${(condAcc[k] / cells * 100).toFixed(1)}%`).join(' '));
}

console.log('\n=== B. 个股层：候选与条件通过率（板块闸全开，只用缓存里被查过的板块）===');
const klIdxOf = new Map(engine.load().kline.dates.map((d, i) => [d, i]));
const kline = engine.load().kline;
const stat = { cand: 0, hit: 0, datesWithCand: 0 };
const condAcc = {};
let noK = 0;
const reasons = {};
for (let i = 2; i < T; i++) {
  const day = dates[i];
  const md = members.byDate[day];
  if (!md) continue;
  const pd1 = dates[i - 1], pd2 = dates[i - 2];
  const cand = new Map();
  for (const name of Object.keys(md)) {
    const list = md[name];
    const arr = [];
    for (const c of list) { const f = SS.stockFeatures(stockPanel, c, day, pd1, pd2); if (f) arr.push({ c, f }); }
    if (!arr.length) continue;
    arr.sort((a, b) => b.f.chg0935 - a.f.chg0935);
    for (let k = 0; k < arr.length; k++) {
      const cur = { f: arr[k].f, block: name, rankInBlock: k + 1 };
      const prev = cand.get(arr[k].c);
      if (!prev || cur.rankInBlock < prev.rankInBlock) cand.set(arr[k].c, cur);
    }
  }
  if (!cand.size) continue;
  stat.datesWithCand++;
  for (const [, item] of cand) {
    const f = item.f;
    const ki = klIdxOf.get(day), kp = klIdxOf.get(pd1);
    const bars = kline.bars[f.code];
    let openGapPct = NaN, ok = false;
    if (bars && bars.length && ki !== undefined && kp !== undefined) {
      const p0 = engine.barPos(bars, kp), p1 = engine.barPos(bars, ki);
      if (p0 >= 0 && p1 >= 0) { const pc = bars[p0][2], op = bars[p1][1]; if (pc > 0) { openGapPct = (op / pc - 1) * 100; ok = true; } }
    }
    if (!ok) { noK++; continue; }
    stat.cand++;
    const res = SS.evaluateStockV11(f, config.stock, { blockOk: true, rankInBlock: item.rankInBlock, openGapPct });
    for (const k in res.checks) condAcc[k] = (condAcc[k] || 0) + (res.checks[k] === true ? 1 : 0);
    const fails = Object.keys(res.checks).filter((k) => !res.checks[k]);
    for (const k of fails) reasons[k] = (reasons[k] || 0) + 1;
    if (res.hit) stat.hit++;
  }
}
console.log('有候选的交易日', stat.datesWithCand, '| 候选(有K线)', stat.cand, '| 命中', stat.hit, '| 无K线跳过', noK);
console.log('条件通过率:');
for (const k of Object.keys(condAcc)) console.log(`  ${k.padEnd(14)} ${(condAcc[k] / stat.cand * 100).toFixed(1)}%`);
console.log('失败计数（按条件）:');
for (const k of Object.keys(reasons).sort((a, b) => reasons[b] - reasons[a])) console.log(`  ${k.padEnd(14)} ${reasons[k]}`);
