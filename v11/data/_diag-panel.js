/* 面板诊断：连续性、排名字段覆盖、与 calendar.json 对齐 */
'use strict';
const fs = require('fs');
const path = require('path');
const P = JSON.parse(fs.readFileSync(path.join(__dirname, 'block-panel.json'), 'utf8'));
const CAL = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'v9', 'calendar.json'), 'utf8'));

const dates = P.dates;
const idx = new Map(dates.map((d, i) => [d, i]));
console.log('面板日期数', dates.length, dates[0], '→', dates[dates.length - 1]);
console.log('calendar.json 日期数', CAL.length, CAL[0], '→', CAL[CAL.length - 1]);

// 面板日期是否为交易日历的子集
const calSet = new Set(CAL);
const notInCal = dates.filter(d => !calSet.has(d));
console.log('面板日期不在 calendar 中的:', notInCal.length, notInCal.slice(0, 10).join(','));
const calInRange = CAL.filter(d => d >= dates[0] && d <= dates[dates.length - 1]);
const missing = calInRange.filter(d => !idx.has(d));
console.log('区间内 calendar 有但面板缺的交易日:', missing.length, missing.slice(0, 10).join(','));

// 每个板块的日期覆盖
const blocks = Object.entries(P.blocks);
const cover = blocks.map(([c, b]) => ({ c, name: b.name, type: b.type, n: Object.values(b.series).filter(v => v.chg != null).length }));
cover.sort((a, b) => b.n - a.n);
const q = (p) => cover[Math.floor(cover.length * p)].n;
console.log('\n板块日期覆盖（chg 非空）: max', cover[0].n, '| p75', q(0.25), '| 中位', q(0.5), '| p25', q(0.75), '| min', cover[cover.length - 1].n);
console.log('覆盖 ≥600 天的板块数', cover.filter(x => x.n >= 600).length, '| ≥300 天', cover.filter(x => x.n >= 300).length, '| ≥100 天', cover.filter(x => x.n >= 100).length);

// 排名字段覆盖
let rankOk = 0, baseOk = 0, rangeOk = 0, ztOk = 0, volOk = 0, maOk = 0, macdOk = 0;
const perDate = new Map();
for (const [, b] of blocks) {
  for (const [d, v] of Object.entries(b.series)) {
    if (v.chg != null) { }
    if (v.rank != null) rankOk++;
    if (v.rankBase != null) baseOk++;
    if (v.range != null) rangeOk++;
    if (v.zt != null) ztOk++;
    if (v.vol != null) volOk++;
    if (v.ma5 != null) maOk++;
    if (v.macd != null) macdOk++;
    if (v.rank != null) {
      let s = perDate.get(d); if (!s) { s = { rank: 0, chg: 0 }; perDate.set(d, s); }
      s.rank++;
    }
    if (v.chg != null) { let s = perDate.get(d); if (!s) { s = { rank: 0, chg: 0 }; perDate.set(d, s); } s.chg++; }
  }
}
console.log('\n字段非空计数:');
console.log('  chg', cover.reduce((a, b) => a + b.n, 0), '| rank', rankOk, '| rankBase', baseOk, '| range(区间涨幅)', rangeOk);
console.log('  zt(涨停家数)', ztOk, '| vol', volOk, '| ma5', maOk, '| macd', macdOk);

const dRank = [...perDate.entries()].filter(([, v]) => v.rank >= 100).length;
console.log('\n有 rank 且覆盖 ≥100 板块的日期数', dRank, '/', perDate.size);

// 连续 5 日窗口可用性（chg 全齐）
function hasWindow(b, i, n) {
  for (let k = 0; k < n; k++) { const d = dates[i - k]; if (!d || b.series[d]?.chg == null) return false; }
  return true;
}
let w5 = 0, w10 = 0, total = 0;
for (const [, b] of blocks) {
  for (let i = 20; i < dates.length; i++) {
    total++;
    if (hasWindow(b, i, 5)) w5++;
    if (hasWindow(b, i, 10)) w10++;
  }
}
console.log('\n(板块,日期) 组合中 5 日连续 chg 可用率', (w5 / total * 100).toFixed(1) + '%', '| 10 日', (w10 / total * 100).toFixed(1) + '%');

// 抽样看一个板块的序列连续性
const sample = cover[0];
console.log('\n抽样板块', sample.c, sample.name, sample.type, '覆盖', sample.n, '天');
const s = P.blocks[sample.c].series;
const ds = Object.keys(s).filter(d => s[d].chg != null).sort();
console.log('前 8 天:', ds.slice(0, 8).map(d => `${d}:${s[d].chg.toFixed(2)}`).join(' '));
console.log('后 8 天:', ds.slice(-8).map(d => `${d}:${s[d].chg.toFixed(2)}`).join(' '));
console.log('样例字段:', JSON.stringify(s[ds[ds.length - 1]]));
const gaps = ds.slice(1).filter((d, i) => idx.get(d) - idx.get(ds[i]) > 1).length;
console.log('序列断档处数:', gaps);
