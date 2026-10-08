/**
 * V11 参数扫描 + 过拟合概率（CSCV / PBO）
 *
 * 为什么是这套方法：板块层规则有 4~6 个阈值，逐个手调必然过拟合。
 * 这里做两件事：
 *   1. 单参数敏感性 —— 看收益是否落在「参数平原」还是「尖峰」（尖峰 = 运气）
 *   2. 组合对称交叉验证 CSCV —— 把交易日切成 S 块，穷举 S/2 块的训练/测试组合，
 *      在训练集选最优参数、看它在测试集的排名，得到 PBO（过拟合概率）。
 *      PBO > 0.5 基本可判定为拟合噪声。
 *
 * 用法：node v11/backtest/sweep.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const engine = require('./engine');
const BS = require('../strategy/block');
const S = require('../lib/stats');
const config = require('../config');

const OUTDIR = path.join(ROOT, config.paths.reports);
if (!fs.existsSync(OUTDIR)) fs.mkdirSync(OUTDIR, { recursive: true });

const { blockPanel } = engine.load();
const ctx = BS.buildBlockContext(blockPanel);
const { dates, T, N } = ctx;
const H = 3;                                   // 前瞻 3 日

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

/* 预计算每个交易日的前瞻收益分位（1 = 最强） */
const iList = [];
const pctl = new Map();       // i -> Float64Array
for (let i = 60; i < T - H; i++) {
  const arr = [];
  for (let j = 0; j < N; j++) { const v = forwardCum(i, j, H); if (Number.isFinite(v)) arr.push({ j, v }); }
  if (arr.length < 30) continue;
  arr.sort((a, b) => a.v - b.v);
  const pc = new Float64Array(N).fill(NaN);
  for (let k = 0; k < arr.length; k++) pc[arr[k].j] = arr.length > 1 ? k / (arr.length - 1) : NaN;
  pctl.set(i, pc);
  iList.push(i);
}
console.log(`可评估交易日 ${iList.length} 天（前瞻 ${H} 日）`);

const BASE = {
  useInstantRank: false, instantRankMax: null, instantRankPctMax: null,
  persist3Pct: 0.10, persist5Pct: 0.10, rps60Min: 80, volShareUp: true,
  requireAboveMa21: true, requireMa5Up: true, requirePrevUp: true,
  minLimitUp: 1, requireDdePositive: false, requireIntradayFlowOk: false,
  maxStrongBlocks: 999,
};

function evalCfg(cfg) {
  const per = [], counts = [];
  for (const i of iList) {
    const feats = BS.blockFeatures(ctx, i);
    const { strong } = BS.evaluateBlocks(ctx, i, cfg, feats);
    counts.push(strong.size);
    if (!strong.size) { per.push(NaN); continue; }
    let s = 0, c = 0;
    for (const [j] of strong) { const v = pctl.get(i)[j]; if (Number.isFinite(v)) { s += v; c++; } }
    per.push(c ? s / c : NaN);
  }
  return { per, counts };
}

function statOf(per) {
  const v = per.filter(Number.isFinite);
  if (v.length < 10) return null;
  const t = S.clusterT(v);
  return { nDays: v.length, mean: +t.mean.toFixed(4), t: +t.t.toFixed(2), selMedian: null };
}

console.log('\n=== 单参数敏感性（其余取默认值）===');
const sens = {};
const AXES = {
  persist3Pct: [null, 0.20, 0.10, 0.05, 0.03],
  persist5Pct: [null, 0.20, 0.10, 0.05, 0.03],
  rps60Min: [null, 60, 70, 80, 90],
  minLimitUp: [0, 1, 2, 3, 5],
  volShareUp: [false, true],
  requireAboveMa21: [false, true],
  requirePrevUp: [false, true],
};
for (const [k, vals] of Object.entries(AXES)) {
  sens[k] = [];
  for (const v of vals) {
    const cfg = Object.assign({}, BASE, { [k]: v });
    const { per, counts } = evalCfg(cfg);
    const st = statOf(per);
    const cSorted = counts.slice().sort((a, b) => a - b);
    sens[k].push({ value: v === null ? 'null' : v, ...(st || { nDays: 0, mean: null, t: null }), selMedian: cSorted[Math.floor(cSorted.length / 2)] });
  }
  console.log(`\n${k}:`);
  for (const s of sens[k]) console.log(`  ${String(s.value).padEnd(6)} 前瞻${H}日分位 ${String(s.mean).padEnd(8)} t ${String(s.t).padEnd(7)} 每日入选中位 ${s.selMedian}  n=${s.nDays}`);
}

console.log('\n=== CSCV / PBO（组合对称交叉验证）===');
const grid = [];
for (const p3 of [null, 0.20, 0.10, 0.05]) {
  for (const p5 of [null, 0.20, 0.10, 0.05]) {
    for (const rp of [null, 70, 80]) {
      for (const vs of [false, true]) {
        grid.push({ p3, p5, rp, vs });
      }
    }
  }
}
console.log(`参数组合数 ${grid.length}`);
const perCols = [];                    // 每个配置的逐日分位
const colStats = [];
for (const g of grid) {
  const cfg = Object.assign({}, BASE, { persist3Pct: g.p3, persist5Pct: g.p5, rps60Min: g.rp, volShareUp: g.vs });
  const { per } = evalCfg(cfg);
  perCols.push(per);
  colStats.push(statOf(per));
}
/* 矩阵：缺失日填 0.5（等价于"随机"，中性），避免用 0 污染 */
const matrix = [];
for (let t = 0; t < iList.length; t++) {
  const row = new Array(grid.length);
  for (let j = 0; j < grid.length; j++) row[j] = Number.isFinite(perCols[j][t]) ? perCols[j][t] : 0.5;
  matrix.push(row);
}
const pbo = S.cscvPBO(matrix, 10);
console.log(`PBO = ${(pbo.pbo * 100).toFixed(1)}%   组合数 ${pbo.nCombos}   配置数 ${pbo.nConfigs}`);
console.log(pbo.pbo > 0.5
  ? '→ PBO > 50%：参数选择基本是在拟合噪声，任何"最优参数"都不可信'
  : '→ PBO ≤ 50%：参数选择相对稳健');

/* 最优 / 最差配置 */
const ranked = grid.map((g, j) => ({ g, st: colStats[j] })).filter((x) => x.st).sort((a, b) => b.st.mean - a.st.mean);
console.log('\n表现最好的 5 个配置:');
ranked.slice(0, 5).forEach((x) => console.log(`  p3=${x.g.p3} p5=${x.g.p5} rps=${x.g.rp} volUp=${x.g.vs}  → 分位 ${x.st.mean} (t ${x.st.t}, n=${x.st.nDays})`));
console.log('表现最差的 3 个配置:');
ranked.slice(-3).forEach((x) => console.log(`  p3=${x.g.p3} p5=${x.g.p5} rps=${x.g.rp} volUp=${x.g.vs}  → 分位 ${x.st.mean} (t ${x.st.t}, n=${x.st.nDays})`));

fs.writeFileSync(path.join(OUTDIR, 'sweep.json'), JSON.stringify({
  generatedAt: new Date().toISOString(), horizon: H, nDays: iList.length,
  sensitivity: sens, pbo: { value: pbo.pbo, nCombos: pbo.nCombos, nConfigs: pbo.nConfigs },
  top: ranked.slice(0, 8).map((x) => ({ cfg: x.g, ...x.st })),
  bottom: ranked.slice(-4).map((x) => ({ cfg: x.g, ...x.st })),
}, null, 2));
console.log('\n已写入', path.join(OUTDIR, 'sweep.json'));
