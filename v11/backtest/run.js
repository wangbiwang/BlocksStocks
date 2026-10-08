/**
 * V11 主回测 / 对照实验
 *
 * 分两层分别评估（可用样本量差一个量级）：
 *
 * 板块层：480 板块 × 592 个可评估交易日。
 *   主指标用「入选板块的前瞻收益**横截面分位**」而不是绝对收益——
 *   因为我们的板块池来自缓存里"被查过"的板块，本身已偏向强势，绝对收益基准被抬高。
 *   分位指标问的是：在当天全部板块里，被选中的板块排在第几档？随机选应≈0.5。
 *
 * 个股层：71 个有候选的交易日、2689 个候选、56 笔命中。
 *   对照的是「可成交 / 09:35 已封板」双曲线，以及 10 条卖出规则。
 *
 * 用法：node v11/backtest/run.js  [--quick]
 */
'use strict';
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const config = require('../config');
const BS = require('../strategy/block');
const RU = require('../strategy/rules');
const engine = require('./engine');
const metrics = require('../lib/metrics');
const stats = require('../lib/stats');

const QUICK = process.argv.includes('--quick');
const OUTDIR = path.join(ROOT, config.paths.reports);
if (!fs.existsSync(OUTDIR)) fs.mkdirSync(OUTDIR, { recursive: true });

const HORIZONS = [1, 3, 5, 10, 20];

function forwardCum(ctx, i, j, n) {
  const { chg, N, T } = ctx;
  let p = 1, c = 0;
  for (let k = 1; k <= n; k++) {
    if (i + k >= T) break;
    const v = chg[(i + k) * N + j];
    if (!Number.isFinite(v)) continue;
    p *= 1 + v / 100; c++;
  }
  return c >= n ? (p - 1) * 100 : NaN;     // 要求窗口完整，避免部分窗口低估
}

/* ------------------------------------------------------------- 板块层 */

function blockLayerTest(modes) {
  const { blockPanel } = engine.load();
  const ctx = BS.buildBlockContext(blockPanel);
  const { dates, T, N } = ctx;

  const acc = {};
  for (const m of modes) {
    const per = {}, abs = {};
    for (const h of HORIZONS) { per[h] = []; abs[h] = []; }
    acc[m] = { selCount: [], per, abs, days: 0 };
  }
  const uniAbs = {};
  for (const h of HORIZONS) uniAbs[h] = [];

  for (let i = 60; i < T - Math.max(...HORIZONS) - 1; i++) {
    const feats = BS.blockFeatures(ctx, i);
    /* 当日各板块前瞻收益 + 横截面分位（1 = 最强） */
    const fwd = {}, pctl = {};
    for (const h of HORIZONS) {
      const arr = [];
      for (let j = 0; j < N; j++) { const v = forwardCum(ctx, i, j, h); if (Number.isFinite(v)) arr.push({ j, v }); }
      arr.sort((a, b) => a.v - b.v);                 // 升序 → 位次越大越强
      const n = arr.length;
      const pc = new Float64Array(N).fill(NaN);
      for (let k = 0; k < n; k++) pc[arr[k].j] = n > 1 ? k / (n - 1) : NaN;
      fwd[h] = arr; pctl[h] = pc;
      if (n) uniAbs[h].push(arr.reduce((a, b) => a + b.v, 0) / n);
    }
    for (const m of modes) {
      const cfg = config.block.modes[m];
      const { strong } = BS.evaluateBlocks(ctx, i, cfg, feats);
      acc[m].selCount.push(strong.size);
      if (!strong.size) continue;
      acc[m].days++;
      for (const h of HORIZONS) {
        let ps = 0, pc = 0, as = 0;
        for (const [j] of strong) {
          if (Number.isFinite(pctl[h][j])) { ps += pctl[h][j]; pc++; }
          const v = forwardCum(ctx, i, j, h);
          if (Number.isFinite(v)) as += v;
        }
        if (pc) { acc[m].per[h].push({ date: dates[i], v: ps / pc }); acc[m].abs[h].push({ date: dates[i], v: as / (pc || 1) }); }
      }
    }
  }

  const out = { universe: {} };
  for (const h of HORIZONS) {
    const v = uniAbs[h];
    out.universe[h] = { meanAbs: +stats.mean(v).toFixed(3), nDays: v.length };
  }
  for (const m of modes) {
    const a = acc[m];
    const sc = a.selCount.slice().sort((x, y) => x - y);
    const res = {
      daysSelected: a.days,
      selMedian: sc[Math.floor(sc.length / 2)],
      selMean: +(a.selCount.reduce((x, y) => x + y, 0) / a.selCount.length).toFixed(2),
      selMax: sc[sc.length - 1],
      byH: {},
    };
    for (const h of HORIZONS) {
      const perArr = a.per[h].map((p) => p.v);
      const absArr = a.abs[h].map((p) => p.v);
      if (!perArr.length) { res.byH[h] = null; continue; }
      const t = stats.clusterT(perArr);
      const tAbs = stats.clusterT(absArr);
      let boot = null, pv = null;
      if (!QUICK && perArr.length > 20) {
        boot = stats.bootstrapMeanCI(perArr, { iters: config.stats.bootstrapIters, seed: config.stats.seed });
        pv = stats.bootstrapPValue(perArr, { iters: config.stats.bootstrapIters, seed: config.stats.seed + 1 });
      }
      res.byH[h] = {
        nDays: perArr.length,
        pctlMean: +t.mean.toFixed(4),
        pctlT: +t.t.toFixed(2),
        pctlCI: boot ? [+boot.lo.toFixed(3), +boot.hi.toFixed(3)] : null,
        pctlP: pv ? +pv.p.toFixed(4) : null,
        absMean: +stats.mean(absArr).toFixed(3),
        absT: +tAbs.t.toFixed(2),
        beatUniverse: +(stats.mean(absArr) - out.universe[h].meanAbs).toFixed(3),
      };
    }
    out[m] = res;
  }
  return out;
}

/* ------------------------------------------------------------- 个股层 */

function stockLayer(modes, ruleKeys) {
  const out = {};
  for (const m of modes) {
    const res = engine.run({ blockMode: m, rules: ruleKeys });
    const rec = {
      stats: {
        datesScanned: res.stats.datesScanned, datesWithStrong: res.stats.datesWithStrong,
        candidates: res.stats.candidates, hits: res.stats.hits, noKline: res.stats.noKline,
      },
      dailyDates: res.stats.seenDates.size, totalTrades: res.trades.length, byRule: {},
    };
    for (const rk of ruleKeys) {
      const all = engine.toTrades(res, rk);
      const tr = engine.toTrades(res, rk, (t) => t.tradeable);
      const sd = engine.toTrades(res, rk, (t) => !t.tradeable);
      const byDayArr = metrics.byDay(tr).map((d) => d.ret);
      rec.byRule[rk] = {
        all: metrics.summarize(all, `${rk}/all`),
        tradeable: metrics.summarize(tr, rk),
        sealed: metrics.summarize(sd, `${rk}/sealed`),
        byYearTradeable: metrics.byYear(tr),
        clusterT: +(stats.clusterT(byDayArr).t || 0).toFixed(2),
        dailyN: byDayArr.length,
      };
    }
    /* 保存可成交明细以便后续做 PBO */
    const tr = engine.toTrades(res, ruleKeys[0], (t) => t.tradeable);
    rec._tradeable = tr;
    out[m] = rec;
  }
  return out;
}

/* ------------------------------------------------------------- 主流程 */

function main() {
  const blockModes = ['v9literal', 'v9', 'persistOnly', 'noVol', 'v11'];
  const ruleKeys = Object.keys(RU.RULES);

  console.log('=== 板块层对照（480 板块 × 592 个可评估交易日）===');
  const bl = blockLayerTest(blockModes);
  console.log('全板块等权前瞻收益：', JSON.stringify(bl.universe));
  console.log('（分位指标：1 = 当日最强；随机选择应 ≈ 0.5）');
  for (const m of blockModes) {
    const r = bl[m];
    console.log(`\n[${m}] 有入选的交易日 ${r.daysSelected}/592  每日入选 中位 ${r.selMedian} 均值 ${r.selMean} 最大 ${r.selMax}`);
    for (const h of HORIZONS) {
      const x = r.byH[h];
      if (!x) { console.log(`  前瞻${h}日: 无样本`); continue; }
      console.log(`  前瞻${h}日: 分位 ${x.pctlMean} (t ${x.pctlT}, p ${x.pctlP}, 95%CI ${JSON.stringify(x.pctlCI)})  绝对 ${x.absMean}% (t ${x.absT})  超额 ${x.beatUniverse}%  n=${x.nDays}`);
    }
  }

  console.log('\n=== 个股层对照（71 个有候选的交易日）===');
  const stockModes = ['all', 'v9', 'persistOnly', 'noVol', 'v11'];
  const sl = stockLayer(stockModes, ruleKeys);
  for (const m of stockModes) {
    const r = sl[m];
    console.log(`\n[${m}] 候选 ${r.stats.candidates}  命中 ${r.stats.hits}  交易 ${r.totalTrades} 笔  覆盖 ${r.dailyDates} 个交易日`);
    const rows = Object.values(r.byRule).map((x) => x.tradeable).filter((x) => x.n > 0);
    rows.sort((a, b) => (b.avg || 0) - (a.avg || 0));
    for (const x of rows) {
      console.log(`  ${x.label.padEnd(12)} n=${String(x.n).padStart(4)} 胜率 ${String(x.winRate).padStart(5)}%  均 ${String(x.avg).padStart(7)}%  中位 ${String(x.median).padStart(7)}%  pf ${String(x.pf).padStart(5)}  回撤 ${String(x.maxDD).padStart(6)}%`);
    }
  }

  const payload = {
    generatedAt: new Date().toISOString(), quick: QUICK,
    blockLayer: bl, stockLayer: sl,
    config: { stock: config.stock, rules: config.rules, cost: config.cost, blockModes: config.block.modes },
  };
  const op = path.join(OUTDIR, 'backtest-v11.json');
  fs.writeFileSync(op, JSON.stringify(payload, null, 2));
  console.log('\n报告已写入', op);
}

if (require.main === module) main();
module.exports = { blockLayerTest, stockLayer, forwardCum, HORIZONS };
