/**
 * V11 最终裁定：板块层规则 vs 「同集合、同数量」随机基准（配对检验）
 *
 * 为什么必须配对：绝对分位水平受两个偏差污染
 *   ① 板块池来自缓存里"被查过"的板块（偏向近期强势）
 *   ② 要求 3/5 日窗口完整，能通过的板块多为被反复查询的热门板块
 * 配对做法：对每个交易日，取出"当日可评估集合"，从中随机抽 k 个（k = 该规则当日实际选中数），
 * 重复 R 次取均值作为当日基准；再对「规则分位 − 基准分位」的逐日差值做聚类 t 检验。
 * 这样日期效应与集合偏差都被消掉，只剩「选得比随机好还是差」。
 *
 * 用法：node v11/test/validate.js [--horizons 1,3,5,10,20]
 */
'use strict';
const path = require('path');
const fs = require('fs');
const ROOT = path.join(__dirname, '..', '..');
const engine = require('../backtest/engine');
const BS = require('../strategy/block');
const S = require('../lib/stats');
const config = require('../config');

const MODES = ['v9literal', 'v9', 'persistOnly', 'noVol', 'v11'];
const HORIZONS = (process.argv.find((a) => a.startsWith('--horizons')) || '--horizons=1,3,5,10,20')
  .split('=')[1].split(',').map(Number);
const R = 40;                                  // 每日随机重复次数
const SEED = 20260915;

const { blockPanel } = engine.load();
const ctx = BS.buildBlockContext(blockPanel);
const { dates, T, N } = ctx;

/* 预计算：每个交易日全板块的前瞻收益分位 */
function forwardCum(i, j, n) {
  let p = 1, c = 0;
  for (let k = 1; k <= n; k++) {
    if (i + k >= T) break;
    const v = ctx.chg[(i + k) * N + j];
    if (!Number.isFinite(v)) continue;
    p *= 1 + v / 100; c++;
  }
  return c >= n ? (p - 1) * 100 : NaN;
}
const HMAX = Math.max(...HORIZONS);
const pctlH = {};
for (const h of HORIZONS) pctlH[h] = new Map();
for (let i = 60; i < T - HMAX - 1; i++) {
  for (const h of HORIZONS) {
    const arr = [];
    for (let j = 0; j < N; j++) { const v = forwardCum(i, j, h); if (Number.isFinite(v)) arr.push({ j, v }); }
    if (arr.length < 30) continue;
    arr.sort((a, b) => a.v - b.v);
    const pc = new Float64Array(N).fill(NaN);
    for (let k = 0; k < arr.length; k++) pc[arr[k].j] = arr.length > 1 ? k / (arr.length - 1) : NaN;
    pctlH[h].set(i, pc);
  }
}

/* 可评估集合：3 日与 5 日累计涨幅都可算 + 有前瞻分位 */
const eligible = new Map();
for (const i of pctlH[HORIZONS[0]].keys()) {
  const pc0 = pctlH[HORIZONS[0]].get(i);
  const list = [];
  for (let j = 0; j < N; j++) {
    let ok = true;
    for (let t = 1; t <= 5; t++) if (!Number.isFinite(ctx.chg[(i - t) * N + j])) { ok = false; break; }
    if (!ok) continue;
    if (HORIZONS.every((h) => Number.isFinite(pctlH[h].get(i)[j]))) list.push(j);
  }
  eligible.set(i, list);
}
const eligDays = [...eligible.keys()].filter((i) => eligible.get(i).length >= 20);
console.log(`可评估交易日 ${eligDays.length} 天，集合规模中位 ${(() => { const a = eligDays.map((i) => eligible.get(i).length).sort((x, y) => x - y); return a[Math.floor(a.length / 2)]; })()}`);

const rng = S.mulberry32(SEED);
const results = {};
for (const mode of MODES) {
  const cfg = config.block.modes[mode];
  results[mode] = {};
  for (const h of HORIZONS) results[mode][h] = [];
  for (const i of eligDays) {
    const pc = pctlH[HORIZONS[0]].get(i);
    const feats = BS.blockFeatures(ctx, i);
    const { strong } = BS.evaluateBlocks(ctx, i, cfg, feats);
    const sel = [...strong.keys()].filter((j) => Number.isFinite(pc[j]));
    if (!sel.length) continue;
    const k = sel.length;
    const pool = eligible.get(i);
    if (pool.length < k) continue;
    for (const h of HORIZONS) {
      const ph = pctlH[h].get(i);
      const selV = sel.map((j) => ph[j]).filter(Number.isFinite);
      if (!selV.length) continue;
      const ruleMean = selV.reduce((a, b) => a + b, 0) / selV.length;
      let baseSum = 0, baseCnt = 0;
      for (let r = 0; r < R; r++) {
        let s = 0, c = 0;
        for (let t = 0; t < k; t++) {
          const j = pool[Math.floor(rng() * pool.length)];
          if (Number.isFinite(ph[j])) { s += ph[j]; c++; }
        }
        if (c) { baseSum += s / c; baseCnt++; }
      }
      if (!baseCnt) continue;
      results[mode][h].push({ date: dates[i], k, rule: ruleMean, base: baseSum / baseCnt, diff: ruleMean - baseSum / baseCnt });
    }
  }
}

console.log('\n规则 vs 同集合同数量随机基准（配对）');
console.log('模式            前瞻  交易天数  每日选k   规则分位  随机基准   差值       t       判定');
const out = { generatedAt: new Date().toISOString(), R, horizons: HORIZONS, modes: {} };
for (const mode of MODES) {
  out.modes[mode] = {};
  for (const h of HORIZONS) {
    const rows = results[mode][h];
    if (rows.length < 15) { console.log(`${mode.padEnd(16)}${String(h).padEnd(6)}n=${rows.length} 样本不足`); continue; }
    const rule = rows.map((x) => x.rule), base = rows.map((x) => x.base), diff = rows.map((x) => x.diff);
    const ks = rows.map((x) => x.k).sort((a, b) => a - b);
    const td = S.clusterT(diff);
    const verdict = td.t > 2.5 ? '显著优于随机' : td.t < -2.5 ? '显著劣于随机' : '与随机无异';
    console.log(`${mode.padEnd(16)}${String(h).padEnd(6)}${String(rows.length).padEnd(10)}${String(ks[Math.floor(ks.length / 2)]).padEnd(10)}${S.mean(rule).toFixed(4).padEnd(10)}${S.mean(base).toFixed(4).padEnd(11)}${(td.mean >= 0 ? '+' : '') + td.mean.toFixed(4)}    ${String(td.t.toFixed(2)).padEnd(8)}${verdict}`);
    out.modes[mode][h] = { nDays: rows.length, kMedian: ks[Math.floor(ks.length / 2)], ruleMean: +S.mean(rule).toFixed(4), baseMean: +S.mean(base).toFixed(4), diff: +td.mean.toFixed(4), t: +td.t.toFixed(2), verdict };
  }
}
const op = path.join(ROOT, config.paths.reports, 'validate.json');
fs.writeFileSync(op, JSON.stringify(out, null, 2));
console.log('\n已写入', op);
