/**
 * V11 统计检验层
 *
 * 为什么需要它：V9 的「30 个信号 82% 胜率」是 7 个条件 AND 出来的，
 * 而单条件胜率只有 46%~53%（基准 50.4%）—— 典型的小样本过拟合形态。
 * 而且 30 个信号只落在 14 个交易日，独立样本被高估。
 * 本模块提供三件事：
 *   1. 按交易日聚类的显著性检验（解决"同日多信号不是独立样本"）
 *   2. 移动块自助法置信区间（解决收益序列自相关导致 t 检验虚高）
 *   3. CSCV / PBO（组合对称交叉验证，直接给出"过拟合概率"）
 */
'use strict';

/* ---------- 确定性随机数（保证结果可复现） ---------- */
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const mean = (x) => (x.length ? x.reduce((a, b) => a + b, 0) / x.length : NaN);
function std(x) {
  const n = x.length;
  if (n < 2) return NaN;
  const m = mean(x);
  return Math.sqrt(x.reduce((a, b) => a + (b - m) * (b - m), 0) / (n - 1));
}
function quantile(sorted, p) {
  if (!sorted.length) return NaN;
  const i = (sorted.length - 1) * p;
  const lo = Math.floor(i), hi = Math.ceil(i);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
}

/* ---------- 移动块自助法 ---------- */
function blockSample(x, L, rng) {
  const n = x.length;
  const out = new Array(n);
  const maxStart = Math.max(0, n - L);
  let start = 0;
  for (let i = 0; i < n; i++) {
    if (i % L === 0) start = Math.floor(rng() * (maxStart + 1));
    out[i] = x[Math.min(n - 1, start + (i % L))];
  }
  return out;
}

/** 均值的块自助置信区间 */
function bootstrapMeanCI(x, opts = {}) {
  const iters = opts.iters || 5000;
  const blockLen = opts.blockLen || Math.max(2, Math.round(Math.cbrt(x.length)));
  const rng = mulberry32(opts.seed || 12345);
  const means = [];
  for (let i = 0; i < iters; i++) means.push(mean(blockSample(x, blockLen, rng)));
  means.sort((a, b) => a - b);
  return { lo: quantile(means, 0.025), hi: quantile(means, 0.975), blockLen, iters, mean: mean(x) };
}

/** H0: 均值 = 0 的自助 p 值（单侧，检验"均值为正"是否显著） */
function bootstrapPValue(x, opts = {}) {
  const iters = opts.iters || 5000;
  const blockLen = opts.blockLen || Math.max(2, Math.round(Math.cbrt(x.length)));
  const rng = mulberry32(opts.seed || 999);
  const obs = mean(x);
  const centered = x.map((v) => v - obs);
  let ge = 0;
  for (let i = 0; i < iters; i++) {
    if (mean(blockSample(centered, blockLen, rng)) >= obs) ge++;
  }
  return { p: (ge + 1) / (iters + 1), obs, blockLen };
}

/** 按交易日聚类后的 t 统计量（先取每日均值，再对日均值做检验） */
function clusterT(dailyMeans) {
  const n = dailyMeans.length;
  if (n < 2) return { t: NaN, n, mean: n ? dailyMeans[0] : NaN };
  const m = mean(dailyMeans);
  const s = std(dailyMeans);
  return { t: m / (s / Math.sqrt(n)), n, mean: m, sd: s };
}

/* ---------- CSCV / PBO（Bailey & López de Prado） ---------- */
function combinations(arr, k) {
  const out = [];
  const rec = (start, cur) => {
    if (cur.length === k) { out.push(cur.slice()); return; }
    for (let i = start; i < arr.length; i++) { cur.push(arr[i]); rec(i + 1, cur); cur.pop(); }
  };
  rec(0, []);
  return out;
}

/**
 * @param {number[][]} R  T×N 矩阵：T 个观测（按时间），N 个参数配置
 * @param {number} S     分块数（偶数）
 * @returns {{pbo:number, nCombos:number, detail:Array, nConfigs:number}}
 */
function cscvPBO(R, S = 10) {
  const T = R.length, N = R[0] ? R[0].length : 0;
  if (S % 2) S++;
  if (T < S * 2 || N < 2) return { pbo: null, nCombos: 0, detail: [], nConfigs: N };
  const per = Math.floor(T / S);
  const blocks = [];
  for (let s = 0; s < S; s++) blocks.push(R.slice(s * per, (s + 1) * per));
  const perf = (rows) => {
    const n = rows.length;
    const out = new Array(N).fill(0);
    for (const r of rows) for (let j = 0; j < N; j++) out[j] += r[j];
    return out.map((v) => v / Math.max(n, 1));
  };
  const combos = combinations([...Array(S).keys()], S / 2);
  const detail = [];
  for (const combo of combos) {
    const tr = new Set(combo);
    const trainRows = [], testRows = [];
    for (let s = 0; s < S; s++) (tr.has(s) ? trainRows : testRows).push(...blocks[s]);
    const pTr = perf(trainRows), pTe = perf(testRows);
    let best = 0;
    for (let j = 1; j < N; j++) if (pTr[j] > pTr[best]) best = j;
    const sorted = pTe.slice().sort((a, b) => a - b);
    const rank = sorted.filter((v) => v <= pTe[best]).length;   // 1..N
    const omega = rank / (N + 1);
    detail.push({ combo: combo.join(','), best, omega, logit: Math.log(omega / (1 - omega)) });
  }
  const pbo = detail.filter((d) => d.logit <= 0).length / detail.length;
  return { pbo, nCombos: detail.length, detail, nConfigs: N };
}

/**
 * 概率夏普比 PSR：考虑偏度/峰度后，Sharpe > 0 的概率
 * PSR = Φ( (SR - 0) * sqrt(n-1) / sqrt(1 - g3*SR + (g4-1)/4*SR^2) )
 */
function psr(returns) {
  const n = returns.length;
  if (n < 4) return null;
  const m = mean(returns), s = std(returns);
  if (!(s > 0)) return null;
  const sr = m / s;
  const g3 = returns.reduce((a, b) => a + Math.pow((b - m) / s, 3), 0) / n;
  const g4 = returns.reduce((a, b) => a + Math.pow((b - m) / s, 4), 0) / n;
  const denom = Math.sqrt(Math.max(1e-12, 1 - g3 * sr + ((g4 - 1) / 4) * sr * sr));
  const z = (sr * Math.sqrt(n - 1)) / denom;
  return { sr, g3, g4, z, psr: normCdf(z) };
}
function normCdf(z) {
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = 0.3989423 * Math.exp((-z * z) / 2);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return z > 0 ? 1 - p : p;
}

/**
 * 降阶夏普比 DSR：在 N 次试验下，"最佳"夏普的期望上限
 * 用 E[max SR] ≈ sqrt(2 ln N) 作为零假设下的最大值，再算 PSR
 */
function deflatedSharpe(returns, nTrials) {
  const r = psr(returns);
  if (!r || !nTrials || nTrials < 2) return null;
  const eMax = Math.sqrt(2 * Math.log(nTrials));
  const n = returns.length;
  const srThreshold = eMax / Math.sqrt(n);
  const z = (r.sr - srThreshold) * Math.sqrt(n - 1) /
    Math.sqrt(Math.max(1e-12, 1 - r.g3 * r.sr + ((r.g4 - 1) / 4) * r.sr * r.sr));
  return { sr: r.sr, srThreshold, dsr: normCdf(z), nTrials };
}

module.exports = {
  mulberry32, mean, std, quantile,
  blockSample, bootstrapMeanCI, bootstrapPValue, clusterT,
  cscvPBO, combinations, psr, deflatedSharpe, normCdf,
};
