/**
 * 涨停次日买入 · 大样本事件研究 v2（2023-05-24 ~ 2026-10-13，全市场日线）
 *
 * v2 相对 v1 增加两件事，都是为了「不被自己骗」：
 *   1) 同跳空分档对照组：涨停股 gap<=-2 的日内反弹，可能只是「所有低开股都反弹」。
 *      必须和当日同 gap 档的全市场样本比，才知道「涨停」这个条件有没有增量。
 *   2) 四个持有期全部按分档输出，尤其 r1o（次日开盘卖）—— A 股 T+1，
 *      买入当日不能卖，r1c（open→close）不可执行，只能作为「反弹强度」的测量。
 *
 * 口径：
 *   信号日 s：收盘涨跌幅 >= 涨停线（主板 9.5 / 创业板科创 19.5 / 北交所 29.5）
 *   入场：s+1 开盘价（无 09:35 盘中数据时的代理）
 *   出场：r1c = s+1 收盘（不可执行，仅测量）/ r1o = s+2 开盘 / r2c = s+2 收盘
 *         r3c = s+3 收盘 / r5c = s+5 收盘
 *   对照：同一入场日、同一 gap 档的全市场等权（同入场价、同出场）
 *   统计单位：入场日（按日聚类的配对 t）
 */
'use strict';
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const KL = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/kline-cache.json'), 'utf8'));
const dates = KL.dates;
const nD = dates.length;

function limitOf(code) {
  if (code.startsWith('bj')) return 29.5;
  const b = code.slice(2);
  if (b.startsWith('30') || b.startsWith('68')) return 19.5;
  return 9.5;
}
const H = ['r1c', 'r1o', 'r2c', 'r3c', 'r5c'];
const BK = [
  { k: 'gap<=-2', lo: -1e9, hi: -2 },
  { k: '-2<gap<=0', lo: -2, hi: 0 },
  { k: '0<gap<=2', lo: 0, hi: 2 },
  { k: '2<gap<=5', lo: 2, hi: 5 },
  { k: 'gap>5', lo: 5, hi: 1e9 },
];
const bkOf = (g) => { for (let i = 0; i < BK.length; i++) if (g > BK[i].lo && g <= BK[i].hi) return BK[i].k; return null; };

// 对照：日期 × 分档 × 持有期
const ctl = {};
for (const b of BK) { ctl[b.k] = {}; for (const h of H) ctl[b.k][h] = { s: new Float64Array(nD), n: new Float64Array(nD) }; }
// 全市场对照（不分档）
const uni = {}; for (const h of H) uni[h] = { s: new Float64Array(nD), n: new Float64Array(nD) };

const events = [];
let nLimitUp = 0, nSealed = 0, nCodes = 0;

for (const code of Object.keys(KL.bars)) {
  const bars = KL.bars[code];
  if (!bars || bars.length < 8) continue;
  nCodes++;
  const lim = limitOf(code);
  for (let e = 2; e < bars.length; e++) {
    const ent = bars[e], s = bars[e - 1], p2 = bars[e - 2];
    if (ent[0] !== s[0] + 1 || s[0] !== p2[0] + 1 || !(p2[2] > 0) || !(s[2] > 0) || !(ent[1] > 0)) continue;
    const nb = (k) => (e + k < bars.length && bars[e + k][0] === ent[0] + k ? bars[e + k] : null);
    const b0 = ent, b1 = nb(1), b2 = nb(2), b4 = nb(4);
    const o = ent[1];
    const vals = {
      r1c: b0 ? (b0[2] / o - 1) * 100 : NaN,
      r1o: b1 ? (b1[1] / o - 1) * 100 : NaN,
      r2c: b1 ? (b1[2] / o - 1) * 100 : NaN,
      r3c: b2 ? (b2[2] / o - 1) * 100 : NaN,
      r5c: b4 ? (b4[2] / o - 1) * 100 : NaN,
    };
    const gap = (o / s[2] - 1) * 100;
    const bk = bkOf(gap);
    for (const h of H) {
      const v = vals[h];
      if (!Number.isFinite(v)) continue;
      uni[h].s[ent[0]] += v; uni[h].n[ent[0]] += 1;
      if (bk) { ctl[bk][h].s[ent[0]] += v; ctl[bk][h].n[ent[0]] += 1; }
    }
    const sigPct = (s[2] / p2[2] - 1) * 100;
    if (!(sigPct >= lim)) continue;
    nLimitUp++;
    const sealedAtOpen = gap >= lim - 0.5;
    if (sealedAtOpen) nSealed++;
    events.push({ code, day: ent[0], lim, gap, bk, sealedAtOpen, ...vals });
  }
}

const mean = (a) => { let s = 0; for (const v of a) s += v; return a.length ? s / a.length : NaN; };
const sd = (a) => { const m = mean(a); let s = 0; for (const v of a) s += (v - m) * (v - m); return a.length > 1 ? Math.sqrt(s / (a.length - 1)) : NaN; };
const quant = (a, q) => { const b = a.slice().sort((x, y) => x - y); return b.length ? b[Math.min(b.length - 1, Math.max(0, Math.round((b.length - 1) * q)))] : NaN; };
const tStat = (a) => (a.length < 3 ? NaN : mean(a) / (sd(a) / Math.sqrt(a.length)));

function stats(rows, h, ctlSrc) {
  const byDay = new Map();
  for (const r of rows) { const v = r[h]; if (!Number.isFinite(v)) continue; (byDay.get(r.day) || byDay.set(r.day, []).get(r.day)).push(v); }
  const all = [], exc = [], raw = [], ctrl = [];
  for (const [d, vs] of byDay) {
    const m = mean(vs); raw.push(m); all.push(...vs);
    const c = ctlSrc ? (ctlSrc[h].n[d] > 0 ? ctlSrc[h].s[d] / ctlSrc[h].n[d] : NaN)
                     : (uni[h].n[d] > 0 ? uni[h].s[d] / uni[h].n[d] : NaN);
    if (Number.isFinite(c)) { exc.push(m - c); ctrl.push(c); }
  }
  return {
    n: all.length, days: byDay.size,
    mean: +mean(all).toFixed(3), median: +quant(all, 0.5).toFixed(3),
    win: +(100 * all.filter(v => v > 0).length / all.length).toFixed(1),
    posDays: +(100 * raw.filter(v => v > 0).length / raw.length).toFixed(0),
    ctrl: +mean(ctrl).toFixed(3),
    excess: +mean(exc).toFixed(3), t: +tStat(exc).toFixed(2),
  };
}

const tradeable = events.filter(e => !e.sealedAtOpen);
const out = {
  meta: { generatedAt: new Date().toISOString(), window: [dates[0], dates[nD - 1]], tradingDays: nD,
    codes: nCodes, nLimitUp, nSealedAtOpen: nSealed, nTradeable: tradeable.length,
    nDays: new Set(events.map(e => e.day)).size },
  overall: {}, byYear: {}, byGap: {}, gapYear: {}, bestSameDay: null,
};
for (const h of H) out.overall[h] = stats(tradeable, h, null);
const years = [...new Set(events.map(e => dates[e.day].slice(0, 4)))].sort();
for (const y of years) {
  const rows = tradeable.filter(e => dates[e.day].startsWith(y));
  out.byYear[y] = { n: rows.length, days: new Set(rows.map(r => r.day)).size,
    stats: Object.fromEntries(H.map(h => [h, stats(rows, h, null)])) };
}
for (const b of BK) {
  const rows = tradeable.filter(e => e.bk === b.k);
  out.byGap[b.k] = { n: rows.length, days: new Set(rows.map(r => r.day)).size,
    stats: Object.fromEntries(H.map(h => [h, stats(rows, h, ctl[b.k])])) };
  out.gapYear[b.k] = {};
  for (const y of years) {
    const rs = rows.filter(e => dates[e.day].startsWith(y));
    out.gapYear[b.k][y] = { n: rs.length, days: new Set(rs.map(r => r.day)).size,
      r1c: stats(rs, 'r1c', ctl[b.k]), r1o: stats(rs, 'r1o', ctl[b.k]), r2c: stats(rs, 'r2c', ctl[b.k]) };
  }
}
// 对照自身：低开股（不分涨停）在同样的入场/出场上表现如何
out.controlByGap = {};
for (const b of BK) {
  const rows = [];
  for (let d = 0; d < nD; d++) for (const h of ['r1c']) void h;
  out.controlByGap[b.k] = {};
}
fs.writeFileSync(path.join(ROOT, 'reports/limitup-gap.json'), JSON.stringify(out, null, 1));
console.log(JSON.stringify(out.meta));
console.log('overall');
for (const h of H) console.log(h, JSON.stringify(out.overall[h]));
console.log('byGap (each horizon: mean | ctrl | excess | t | win | posDays)');
for (const b of BK) {
  const line = H.map(h => h + '=' + out.byGap[b.k].stats[h].mean + '/' + out.byGap[b.k].stats[h].ctrl + '/x' + out.byGap[b.k].stats[h].excess + '/t' + out.byGap[b.k].stats[h].t + '/w' + out.byGap[b.k].stats[h].win + '/d+' + out.byGap[b.k].stats[h].posDays).join('  ');
  console.log(b.k, 'n=' + out.byGap[b.k].n, 'days=' + out.byGap[b.k].days);
  console.log('  ' + line);
}
