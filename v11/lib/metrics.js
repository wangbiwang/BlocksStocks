/**
 * V11 绩效指标
 *
 * 与 v9/backtest.js 的区别：
 *   - 区分「可成交 / 已封板」两池分别统计
 *   - 同时给出胜率、均收益、中位数、盈亏比、最大回撤
 *   - 提供按年、按板块类型、按入场涨幅分桶的分组统计
 *   - 「均值为正但中位数为负」这类强右偏分布会被显式标记（rightSkew 警告）
 */
'use strict';

function round(x, n = 2) { return Number.isFinite(x) ? +x.toFixed(n) : null; }

/**
 * @param {Array<{ret:number, date:string, year?:string, group?:string, hold?:number}>} trades
 */
function summarize(trades, label) {
  const n = trades.length;
  if (!n) return { label, n: 0, winRate: null, avg: null, median: null, pf: null, maxDD: null, worst: null, best: null, rightSkew: false };
  const rs = trades.map((t) => t.ret).slice().sort((a, b) => a - b);
  const sum = rs.reduce((a, b) => a + b, 0);
  const avg = sum / n;
  const median = n % 2 ? rs[(n - 1) / 2] : (rs[n / 2 - 1] + rs[n / 2]) / 2;
  const wins = rs.filter((r) => r > 0);
  const losses = rs.filter((r) => r <= 0);
  const gain = wins.reduce((a, b) => a + b, 0);
  const loss = Math.abs(losses.reduce((a, b) => a + b, 0));
  const pf = loss > 1e-9 ? gain / loss : (gain > 0 ? Infinity : null);
  /* 顺序复利回撤（近似；非真实组合回撤，仅用于横向比较） */
  let eq = 1, peak = 1, maxDD = 0;
  for (const t of trades) {
    eq *= 1 + t.ret / 100;
    if (eq > peak) peak = eq;
    const dd = eq / peak - 1;
    if (dd < maxDD) maxDD = dd;
  }
  const holds = trades.map((t) => t.hold).filter((h) => Number.isFinite(h));
  return {
    label,
    n,
    winRate: round((wins.length / n) * 100, 1),
    avg: round(avg, 2),
    median: round(median, 2),
    pf: Number.isFinite(pf) ? round(pf, 2) : null,
    maxDD: round(maxDD * 100, 1),
    worst: round(rs[0], 2),
    best: round(rs[n - 1], 2),
    avgHold: holds.length ? round(holds.reduce((a, b) => a + b, 0) / holds.length, 2) : null,
    /* 强右偏：均值被少数大赢家拉动，中位数为负 —— 这类规则靠笔数与仓位管理，不靠胜率 */
    rightSkew: avg > 0 && median < 0,
    p5: round(rs[Math.floor(n * 0.05)], 2),
    p95: round(rs[Math.min(n - 1, Math.floor(n * 0.95))], 2),
  };
}

function groupBy(trades, keyFn) {
  const m = new Map();
  for (const t of trades) {
    const k = keyFn(t);
    if (k == null) continue;
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(t);
  }
  return m;
}

function byYear(trades) {
  const out = [];
  for (const [y, ts] of [...groupBy(trades, (t) => t.date.slice(0, 4)).entries()].sort()) {
    out.push(summarize(ts, y));
  }
  return out;
}

function byField(trades, fn, name) {
  const out = [];
  for (const [k, ts] of [...groupBy(trades, fn).entries()].sort()) {
    out.push(summarize(ts, `${name}=${k}`));
  }
  return out;
}

/** 按入场涨幅分桶 */
function byEntryBucket(trades, edges = [0, 2, 3, 4, 5, 6, 7, 8, 9, 100]) {
  const out = [];
  for (let i = 0; i < edges.length - 1; i++) {
    const lo = edges[i], hi = edges[i + 1];
    const ts = trades.filter((t) => t.entryChg >= lo && t.entryChg < hi);
    if (ts.length) out.push(summarize(ts, `${lo}~${hi}%`));
  }
  return out;
}

/** 按日聚合：同一天多笔信号本质是同一个板块下注，独立样本应取「每日一笔」 */
function byDay(trades) {
  const m = groupBy(trades, (t) => t.date);
  const out = [];
  for (const [d, ts] of [...m.entries()].sort()) {
    out.push({ date: d, n: ts.length, ret: ts.reduce((a, b) => a + b.ret, 0) / ts.length });
  }
  return out;
}

module.exports = { summarize, byYear, byField, byEntryBucket, byDay, groupBy, round };
