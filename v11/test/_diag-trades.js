/* 交易明细核对：把若干笔交易的买入价/卖出价/原始 bar 打出来 */
'use strict';
const path = require('path');
const engine = require('../backtest/engine');
const RU = require('../strategy/rules');
const config = require('../config');

const { kline } = engine.load();
const klIdxOf = new Map(kline.dates.map((d, i) => [d, i]));
const ruleKey = process.argv[2] || 'hold_1d_open';
const mode = process.argv[3] || 'all';

const res = engine.run({ blockMode: mode });
const list = [];
for (const t of res.trades) {
  const r = t.ruleRet[ruleKey];
  if (r == null || !t.tradeable) continue;
  list.push({ t, r });
}
list.sort((a, b) => b.r - a.r);
console.log(`mode=${mode} rule=${ruleKey} 可成交 n=${list.length}`);
console.log('\n收益最高的 8 笔:');
for (const { t, r } of list.slice(0, 8)) {
  const bars = kline.bars[t.code];
  const ki = klIdxOf.get(t.date);
  const p1 = engine.barPos(bars, ki);
  const seg = bars.slice(Math.max(0, p1 - 1), p1 + 3);
  console.log(`\n${t.code} ${t.name} ${t.date} 涨幅@09:35=${t.entryChg}% ret=${r.toFixed(2)}% hold=${t.ruleHold[ruleKey]}`);
  console.log(`  entry=${t.entry.toFixed(3)}  当日bar[D]=${JSON.stringify(bars[p1])}`);
  console.log(`  原始序列 ${JSON.stringify(seg)}`);
}
console.log('\n收益最低的 4 笔:');
for (const { t, r } of list.slice(-4)) {
  const bars = kline.bars[t.code];
  const ki = klIdxOf.get(t.date);
  const p1 = engine.barPos(bars, ki);
  const seg = bars.slice(Math.max(0, p1 - 1), p1 + 3);
  console.log(`\n${t.code} ${t.name} ${t.date} 涨幅@09:35=${t.entryChg}% ret=${r.toFixed(2)}% hold=${t.ruleHold[ruleKey]}`);
  console.log(`  entry=${t.entry.toFixed(3)}  当日bar[D]=${JSON.stringify(bars[p1])}  原始 ${JSON.stringify(seg)}`);
}
/* 分布检查 */
const rs = list.map((x) => x.r);
rs.sort((a, b) => a - b);
const q = (p) => rs[Math.min(rs.length - 1, Math.floor(rs.length * p))];
console.log(`\n收益分位: min ${q(0).toFixed(2)} p25 ${q(.25).toFixed(2)} 中位 ${q(.5).toFixed(2)} p75 ${q(.75).toFixed(2)} max ${q(1).toFixed(2)}`);
console.log('单笔 >25% 的笔数:', rs.filter((x) => x > 25).length, '| < -25% 的笔数:', rs.filter((x) => x < -25).length);
/* 校验 bar 时间间距 */
const sample = list[0].t;
const bars = kline.bars[sample.code];
const ki = klIdxOf.get(sample.date);
const p1 = engine.barPos(bars, ki);
console.log(`\n校验 ${sample.code}: D 的全局 idx=${bars[p1][0]} (${kline.dates[bars[p1][0]]})，下一根 idx=${bars[p1 + 1] ? bars[p1 + 1][0] : 'NA'} (${bars[p1 + 1] ? kline.dates[bars[p1 + 1][0]] : 'NA'})`);
console.log('该股 bars 根数', bars.length, '首', kline.dates[bars[0][0]], '末', kline.dates[bars[bars.length - 1][0]]);
