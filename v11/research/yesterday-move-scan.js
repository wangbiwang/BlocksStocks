/**
 * 信号扫描：昨日涨跌幅分档 → 次日开盘买入，不同持有期的表现（2023-05 ~ 2026-10）
 *
 * 为什么做这个：涨停事件研究已经证明「涨停次日买」在每个可执行持有期都是负的。
 * 但那只回答了一个点。真正要回答的是——「追强」这个方向本身错在符号，还是只有涨停这一档错？
 * 于是把昨日涨跌幅切成 8 档，用同一套入出场口径扫描全市场 3552 只，看有没有哪一档是正的。
 *
 * 口径：入场 = 次日开盘；出场 = 次次日开盘(r1o) / 次次日收盘(r2c) / 第 3 日收盘(r3c)
 *       对照 = 当日全市场等权（同入场价、同出场）；统计单位 = 入场日（按日聚类 t）
 */
'use strict';
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const KL = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/kline-cache.json'), 'utf8'));
const dates = KL.dates;
const nD = dates.length;
// MAIN_ONLY=1 时只保留主板（sh60* / sz00*），让「>=9.5 档」等价于「涨停」，
// 否则 20% 涨跌幅的创业板票会把「接近涨停」和「涨停」混在同一档里。
const MAIN_ONLY = process.env.MAIN_ONLY === '1';

const BK = [
  { k: 'sig<=-9.5', lo: -1e9, hi: -9.5 },
  { k: '-9.5~-7', lo: -9.5, hi: -7 },
  { k: '-7~-3', lo: -7, hi: -3 },
  { k: '-3~0', lo: -3, hi: 0 },
  { k: '0~3', lo: 0, hi: 3 },
  { k: '3~7', lo: 3, hi: 7 },
  { k: '7~9.5', lo: 7, hi: 9.5 },
  { k: 'sig>=9.5', lo: 9.5, hi: 1e9 },
];
const bkOf = (v) => { for (const b of BK) if (v > b.lo && v <= b.hi) return b.k; return null; };
const H = ['r1o', 'r2c', 'r3c'];

const mk = () => { const o = {}; for (const h of H) o[h] = { s: new Float64Array(nD), n: new Float64Array(nD), pos: new Float64Array(nD) }; return o; };
const SCAN = {}; for (const b of BK) SCAN[b.k] = mk();
const ALL = mk();

for (const code of Object.keys(KL.bars)) {
  if (MAIN_ONLY && !(code.startsWith('sh60') || code.startsWith('sz00'))) continue;
  const bars = KL.bars[code];
  if (!bars || bars.length < 6) continue;
  for (let e = 1; e < bars.length; e++) {
    const ent = bars[e], s = bars[e - 1], p2 = e >= 2 ? bars[e - 2] : null;
    if (!p2 || ent[0] !== s[0] + 1 || s[0] !== p2[0] + 1) continue;
    if (!(p2[2] > 0) || !(ent[1] > 0)) continue;
    const nb = (k) => (e + k < bars.length && bars[e + k][0] === ent[0] + k ? bars[e + k] : null);
    const o = ent[1], b1 = nb(1), b2 = nb(2), b4 = nb(4);
    const vals = {
      r1o: b1 ? (b1[1] / o - 1) * 100 : NaN,
      r2c: b1 ? (b1[2] / o - 1) * 100 : NaN,
      r3c: b2 ? (b2[2] / o - 1) * 100 : NaN,
    };
    const sig = (s[2] / p2[2] - 1) * 100;
    const bk = bkOf(sig);
    for (const h of H) {
      const v = vals[h]; if (!Number.isFinite(v)) continue;
      const d = ent[0];
      ALL[h].s[d] += v; ALL[h].n[d] += 1; ALL[h].pos[d] += v > 0 ? 1 : 0;
      if (bk) { SCAN[bk][h].s[d] += v; SCAN[bk][h].n[d] += 1; SCAN[bk][h].pos[d] += v > 0 ? 1 : 0; }
    }
  }
}

const stat = (src, h, yearFilter) => {
  const s = src[h].s, n = src[h].n, pos = src[h].pos;
  let days = 0, daySum = 0, excSum = 0, excSq = 0, tot = 0, p = 0, nTot = 0;
  for (let d = 0; d < nD; d++) {
    if (yearFilter && !dates[d].startsWith(yearFilter)) continue;
    if (n[d] < 1 || ALL[h].n[d] < 1) continue;
    const m = s[d] / n[d], c = ALL[h].s[d] / ALL[h].n[d];
    const x = m - c;
    days++; daySum += m; excSum += x; excSq += x * x;
    tot += s[d]; p += pos[d]; nTot += n[d];
  }
  const excMean = days ? excSum / days : NaN;
  const sd = days > 1 ? Math.sqrt((excSq - days * excMean * excMean) / (days - 1)) : NaN;
  return {
    n: nTot, days,
    pooled: +(tot / nTot).toFixed(3),
    dayMean: +(daySum / days).toFixed(3),
    excess: +excMean.toFixed(3),
    t: days > 1 ? +(excMean / (sd / Math.sqrt(days))).toFixed(2) : null,
    win: +(100 * p / nTot).toFixed(1),
  };
};

const out = { meta: { generatedAt: new Date().toISOString(), window: [dates[0], dates[nD - 1]], buckets: BK.map(b => b.k) }, scan: {}, byYear: {} };
const years = ['2024', '2025', '2026'];
for (const b of BK) {
  out.scan[b.k] = { n: SCAN[b.k].r1o.n.reduce((a, v) => a + v, 0), stats: {} };
  for (const h of H) out.scan[b.k].stats[h] = stat(SCAN[b.k], h, null);
  out.byYear[b.k] = {};
  for (const y of years) out.byYear[b.k][y] = Object.fromEntries(H.map(h => [h, stat(SCAN[b.k], h, y)]));
}
fs.writeFileSync(path.join(ROOT, MAIN_ONLY ? 'reports/yesterday-move-scan-main.json' : 'reports/yesterday-move-scan.json'), JSON.stringify(out, null, 1));

console.log('bucket | n | r1o(excess,t) | r2c(excess,t) | r3c(excess,t)');
for (const b of BK) {
  const t = out.scan[b.k].stats;
  console.log([b.k, out.scan[b.k].n, t.r1o.pooled + '/x' + t.r1o.excess + '/t' + t.r1o.t,
    t.r2c.pooled + '/x' + t.r2c.excess + '/t' + t.r2c.t,
    t.r3c.pooled + '/x' + t.r3c.excess + '/t' + t.r3c.t].join(' | '));
}
