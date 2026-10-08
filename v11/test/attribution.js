/**
 * V11 归因分析 —— 「V9 瞬时排名的 +0.077 到底靠什么？」
 *
 * 三个问题：
 *   A. 逐条件消融：v9 模式有 7 个条件（瞬时排名 / 趋势3项 / 广度 / 资金2项），
 *      把每个单独去掉，看效果量掉多少 → 找出真正的贡献项。
 *   B. 排名分位阈值扫描：rank ≤ 5（前0.37%）在本地数据上几乎不触发，
 *      那么「选多宽」才是最优？扫 0.5%~40%。
 *   C. 稳健性：按年拆分 + 样本内/外半分 + 多重检验校正。
 *      （我前后测了 5 模式 × 5 前瞻 = 25 组，"某一组 t=3.16" 未必经得起校正）
 *
 * 统一口径：所有配置的「入选」都与同一个固定池求交（3日/5日窗口完整 + 该前瞻有分位），
 * 池内随机抽同样数量做配对基准，逐日差值做聚类 t 检验。
 *
 * 用法：node v11/test/attribution.js [--horizons 3,5] [--R 40]
 */
'use strict';
const path = require('path');
const fs = require('fs');
const ROOT = path.join(__dirname, '..', '..');
const engine = require('../backtest/engine');
const BS = require('../strategy/block');
const S = require('../lib/stats');
const config = require('../config');

const argv = process.argv;
const HORIZONS = (argv.find((a) => a.startsWith('--horizons=')) || '--horizons=3,5').split('=')[1].split(',').map(Number);
const R = Number((argv.find((a) => a.startsWith('--R=')) || '--R=40').split('=')[1]);

const { blockPanel } = engine.load();
const ctx = BS.buildBlockContext(blockPanel);
const { dates, T, N } = ctx;
const HMAX = Math.max(...HORIZONS);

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

/* 预计算每个日期的前瞻分位 */
const pctlH = {};
for (const h of HORIZONS) pctlH[h] = new Map();
const iAll = [];
for (let i = 60; i < T - HMAX - 1; i++) {
  let any = false;
  for (const h of HORIZONS) {
    const arr = [];
    for (let j = 0; j < N; j++) { const v = forwardCum(i, j, h); if (Number.isFinite(v)) arr.push({ j, v }); }
    if (arr.length < 30) continue;
    arr.sort((a, b) => a.v - b.v);
    const pc = new Float64Array(N).fill(NaN);
    for (let k = 0; k < arr.length; k++) pc[arr[k].j] = arr.length > 1 ? k / (arr.length - 1) : NaN;
    pctlH[h].set(i, pc);
    any = true;
  }
  if (any && HORIZONS.every((h) => pctlH[h].has(i))) iAll.push(i);
}

/* 固定池：3/5 日窗口完整 + 所有前瞻都有分位 */
const pool = new Map();
for (const i of iAll) {
  const list = [];
  for (let j = 0; j < N; j++) {
    let ok = true;
    for (let t = 1; t <= 5; t++) if (!Number.isFinite(ctx.chg[(i - t) * N + j])) { ok = false; break; }
    if (!ok) continue;
    if (HORIZONS.every((h) => Number.isFinite(pctlH[h].get(i)[j]))) list.push(j);
  }
  pool.set(i, list);
}
const days = iAll.filter((i) => pool.get(i).length >= 20);
console.log(`分析区间 ${dates[days[0]]} → ${dates[days[days.length - 1]]}，交易日 ${days.length} 天，池中位 ${(() => { const a = days.map((i) => pool.get(i).length).sort((x, y) => x - y); return a[Math.floor(a.length / 2)]; })()} 个板块`);

/* 特征缓存 */
const featsCache = new Map();
function featsAt(i) { if (!featsCache.has(i)) featsCache.set(i, BS.blockFeatures(ctx, i)); return featsCache.get(i); }

const rng = S.mulberry32(424242);

/**
 * 双基准对照 —— 单基准会误判，因为两种问法问的是不同问题：
 *   A) baseMatched：只在「该规则能选到的范围（固定池）」内随机抽同样数量
 *      → 问「在它的可行域内，它挑得比随机好吗？」
 *   B) baseFull：在当日「全部有前瞻分位的板块」内随机抽同样数量（含池外）
 *      → 问「它整体上跑赢随机了吗？」，把"可行域本身是否吃亏"也算进来
 * 若 A 正而 B 负 → 该规则的长处被它的可行域限制拖累了；反之亦然。
 */
function evalConfig(cfg) {
  const rows = [];
  let inPool = 0, outPool = 0;
  for (const i of days) {
    const feats = featsAt(i);
    const { strong } = BS.evaluateBlocks(ctx, i, cfg, feats);
    if (!strong.size) continue;
    const poolSet = new Set(pool.get(i).map((j) => j));
    const selAll = [...strong.keys()];
    let a = 0, b = 0;
    for (const j of selAll) (poolSet.has(j) ? a++ : b++);
    inPool += a; outPool += b;
    if (!a) continue;                        // 池内无入选则无法做配对
    const sel = selAll.filter((j) => poolSet.has(j));
    const k = sel.length;
    const pl = pool.get(i);
    const rec = { date: dates[i], k, diff: {}, diffFull: {}, rule: {} };
    let bad = false;
    for (const h of HORIZONS) {
      const ph = pctlH[h].get(i);
      const selV = sel.map((j) => ph[j]).filter(Number.isFinite);
      if (!selV.length) { bad = true; break; }
      const ruleMean = selV.reduce((x, y) => x + y, 0) / selV.length;
      /* A) 池内随机 */
      let bs = 0, bc = 0;
      /* B) 全池随机（当日所有有分位的板块） */
      const full = fullPool.get(i);
      let fs = 0, fc = 0;
      for (let r = 0; r < R; r++) {
        let s = 0, c = 0;
        for (let t = 0; t < k; t++) {
          const j = pl[Math.floor(rng() * pl.length)];
          if (Number.isFinite(ph[j])) { s += ph[j]; c++; }
        }
        if (c) { bs += s / c; bc++; }
        let s2 = 0, c2 = 0;
        for (let t = 0; t < k; t++) {
          const j = full[Math.floor(rng() * full.length)];
          if (Number.isFinite(ph[j])) { s2 += ph[j]; c2++; }
        }
        if (c2) { fs += s2 / c2; fc++; }
      }
      if (!bc || !fc) { bad = true; break; }
      rec.rule[h] = ruleMean;
      rec.diff[h] = ruleMean - bs / bc;
      rec.diffFull[h] = ruleMean - fs / fc;
    }
    if (!bad) rows.push(rec);
  }
  return { rows, inPool, outPool };
}

/** 当日全部有前瞻分位的板块（不限窗口完整性） */
const fullPool = new Map();
for (const i of iAll) {
  const fset = [];
  for (let j = 0; j < N; j++) if (HORIZONS.every((h) => Number.isFinite(pctlH[h].get(i)[j]))) fset.push(j);
  fullPool.set(i, fset);
}

function report(name, rows) {
  const out = { name };
  for (const h of HORIZONS) {
    const d = rows.map((r) => r.diff[h]).filter(Number.isFinite);
    const dF = rows.map((r) => r.diffFull[h]).filter(Number.isFinite);
    if (d.length < 15) { out['h' + h] = { nDays: d.length, note: '样本不足' }; continue; }
    const t = S.clusterT(d), tF = S.clusterT(dF);
    out['h' + h] = { nDays: d.length, diff: +t.mean.toFixed(4), t: +t.t.toFixed(2), diffFull: +tF.mean.toFixed(4), tFull: +tF.t.toFixed(2) };
  }
  return out;
}

/* ───────────────── A. 逐条件消融 ───────────────── */
const V9 = config.block.modes.v9;
const ABLATIONS = {
  'v9_full（全部7条件）': {},
  'drop 瞬时排名': { useInstantRank: false },
  'drop 资金-大单为正': { requireDdePositive: false },
  'drop 资金-09:35不恶化': { requireIntradayFlowOk: false },
  'drop 趋势(21日线/5日线)': { requireAboveMa21: false, requireMa5Up: false },
  'drop 广度(涨停家数)': { minLimitUp: 0 },
  'drop 昨日上涨': { requirePrevUp: false },
  'only 瞬时排名': {
    persist3Pct: null, persist5Pct: null, rps60Min: null, volShareUp: false,
    requireAboveMa21: false, requireMa5Up: false, requirePrevUp: false,
    minLimitUp: 0, requireDdePositive: false, requireIntradayFlowOk: false,
  },
  'only 资金-大单为正': { useInstantRank: false, requireAboveMa21: false, requireMa5Up: false, requirePrevUp: false, minLimitUp: 0, requireIntradayFlowOk: false },
  'only 趋势': { useInstantRank: false, requireDdePositive: false, requireIntradayFlowOk: false, requirePrevUp: false, minLimitUp: 0 },
  'only 广度': { useInstantRank: false, requireDdePositive: false, requireIntradayFlowOk: false, requirePrevUp: false, requireAboveMa21: false, requireMa5Up: false },
};

console.log('\n════════ A. 逐条件消融 ════════');
console.log('（配对差值 = 规则分位 − 随机分位。池内=只在规则可行域内抽；全池=当日全部有分位板块内抽）');
console.log('配置'.padEnd(24) + HORIZONS.map((h) => `前瞻${h}日 [池内|全池]`.padEnd(28)).join('') + '每日k  池内/池外');
const abResults = [];
const fmt = (x, base) => {
  if (!x || x.note) return `n=${x ? x.nDays : 0} 样本不足`.padEnd(28);
  const a = `${(base ? x.diffFull : x.diff) >= 0 ? '+' : ''}${(base ? x.diffFull : x.diff).toFixed(4)} (t${(base ? x.tFull : x.t).toFixed(2)})`;
  return a.padEnd(28);
};
for (const [name, ov] of Object.entries(ABLATIONS)) {
  const cfg = Object.assign({}, V9, ov);
  const { rows, inPool, outPool } = evalConfig(cfg);
  const r = report(name, rows);
  const km = rows.map((x) => x.k).sort((a, b) => a - b);
  abResults.push({ name, ...r, kMedian: km[Math.floor(km.length / 2)] || 0, inPool, outPool });
  console.log(name.padEnd(24) +
    HORIZONS.map((h) => (fmt(r['h' + h], false) + fmt(r['h' + h], true)).padEnd(28)).join('') +
    `${String(km[Math.floor(km.length / 2)] || 0).padEnd(7)}${inPool}/${outPool}`);
}

/* ───────────────── B. 排名分位阈值扫描 ───────────────── */
console.log('\n════════ B. 瞬时排名分位阈值扫描（其余条件同 v9_full）════════');
const sweepRows = [];
for (const pct of [0.0037, 0.01, 0.02, 0.05, 0.10, 0.20, 0.40]) {
  const cfg = Object.assign({}, V9, { instantRankPctMax: pct });
  const { rows, inPool, outPool } = evalConfig(cfg);
  const r = report(`rank≤${(pct * 100).toFixed(2)}%`, rows);
  const km = rows.map((x) => x.k).sort((a, b) => a - b);
  sweepRows.push({ pct, ...r, kMedian: km[Math.floor(km.length / 2)] || 0, inPool, outPool });
  console.log(`≤${(pct * 100).toFixed(2)}%`.padEnd(10) + `k中位 ${String(km[Math.floor(km.length / 2)] || 0).padEnd(5)}` +
    HORIZONS.map((h) => (fmt(r['h' + h], false) + fmt(r['h' + h], true)).padEnd(28)).join('') +
    `池内/池外 ${inPool}/${outPool}`);
}

/* ───────────────── C. 稳健性：按年 / 样本内外 / 多重检验 ───────────────── */
console.log('\n════════ C. 稳健性检验（对表现最好的两个候选）════════');
const CANDIDATES = {
  'v9_full': {},
  'persistOnly(=v11定稿)': null,
};
const candRows = {};
for (const [name, ov] of Object.entries(CANDIDATES)) {
  const cfg = ov === null ? config.block.modes.persistOnly : Object.assign({}, V9, ov);
  candRows[name] = evalConfig(cfg).rows;
}
const years = [...new Set(days.map((i) => dates[i].slice(0, 4)))].sort();
console.log('\n按年拆分（前瞻3日，差值 / t / 天数）:');
console.log('配置'.padEnd(26) + years.map((y) => y.padEnd(20)).join(''));
for (const [name, rows] of Object.entries(candRows)) {
  const h = HORIZONS[0];
  console.log(name.padEnd(26) + years.map((y) => {
    const d = rows.filter((r) => r.date.slice(0, 4) === y).map((r) => r.diff[h]).filter(Number.isFinite);
    if (d.length < 15) return `n=${d.length} 样本少`.padEnd(20);
    const t = S.clusterT(d);
    return `${(t.mean >= 0 ? '+' : '') + t.mean.toFixed(4)} (t${t.t.toFixed(1)}, n${d.length})`.padEnd(20);
  }).join(''));
}

/* 样本内/外半分：前半选最优配置，看它在后半的表现 */
console.log('\n样本内/外半分（前半 2024-2025 选最优，后半 2026 检验）:');
const halfIdx = Math.floor(days.length / 2);
const cutDate = dates[days[halfIdx]];
const inSample = {}, outSample = {};
for (const [name, ov] of Object.entries({ ...ABLATIONS, ...Object.fromEntries(sweepRows.map((s) => [`rank≤${(s.pct * 100).toFixed(2)}%`, { instantRankPctMax: s.pct }])) })) {
  const cfg = Object.assign({}, V9, ov === null ? {} : ov);
  if (ov === null) continue;
  const { rows } = evalConfig(cfg);
  const h = HORIZONS[0];
  const a = rows.filter((r) => r.date < cutDate).map((r) => r.diff[h]).filter(Number.isFinite);
  const b = rows.filter((r) => r.date >= cutDate).map((r) => r.diff[h]).filter(Number.isFinite);
  if (a.length < 20 || b.length < 20) continue;
  inSample[name] = S.mean(a);
  outSample[name] = { mean: S.mean(b), n: b.length };
}
const rankedIn = Object.entries(inSample).sort((x, y) => y[1] - x[1]);
console.log(`  切分日 ${cutDate}`);
console.log('  样本内最优 3 个配置 → 其样本外表现:');
for (const [name, v] of rankedIn.slice(0, 3)) {
  const o = outSample[name];
  console.log(`    ${name.padEnd(26)} 样本内 ${(v >= 0 ? '+' : '') + v.toFixed(4)}  →  样本外 ${(o.mean >= 0 ? '+' : '') + o.mean.toFixed(4)} (n=${o.n})`);
}
const oosMeans = Object.values(outSample).map((x) => x.mean);
console.log(`  全部 ${oosMeans.length} 个配置的样本外均值: 中位 ${S.quantile(oosMeans.slice().sort((a, b) => a - b), 0.5).toFixed(4)}，为正的 ${oosMeans.filter((x) => x > 0).length}/${oosMeans.length} 个`);

/* 多重检验 */
const allT = [];
for (const r of abResults) for (const h of HORIZONS) if (r['h' + h] && !r['h' + h].note) allT.push(r['h' + h].t);
for (const r of sweepRows) for (const h of HORIZONS) if (r['h' + h] && !r['h' + h].note) allT.push(r['h' + h].t);
const sig = allT.filter((t) => Math.abs(t) > 2.5).length;
console.log(`\n多重检验视角：共检验 ${allT.length} 组，|t|>2.5 的 ${sig} 组（${(sig / allT.length * 100).toFixed(1)}%）；`);
console.log(`  纯随机下预期约 1.2% 假阳性 → 期望 ${(allT.length * 0.012).toFixed(1)} 组。`);
console.log(`  |t|>3 的 ${allT.filter((t) => Math.abs(t) > 3).length} 组。`);

const op = path.join(ROOT, config.paths.reports, 'attribution.json');
fs.writeFileSync(op, JSON.stringify({ generatedAt: new Date().toISOString(), horizons: HORIZONS, R, nDays: days.length, cutDate, ablations: abResults, rankSweep: sweepRows, byYear: Object.fromEntries(Object.entries(candRows).map(([k, rows]) => [k, years.map((y) => { const d = rows.filter((r) => r.date.slice(0, 4) === y).map((r) => r.diff[HORIZONS[0]]).filter(Number.isFinite); return { year: y, n: d.length, ...(d.length >= 15 ? { mean: +S.mean(d).toFixed(4), t: +S.clusterT(d).t.toFixed(2) } : {}) }; })])) }, null, 2));
console.log('\n已写入', op);
