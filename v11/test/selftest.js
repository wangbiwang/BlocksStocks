/**
 * V11 自检（不依赖外部网络，全部基于已落盘数据 + 合成数据）
 * 运行：node v11/test/selftest.js
 *
 * 这些断言的目的：把已抓出过的三类 bug 变成永久防线
 *   1. K 线日期索引错位（曾导致「前收 28.54 而 09:35 涨 16.58%」）
 *   2. 卖出规则在窗口内未触发时回退到「持有到数据末尾」（曾产生持有 609 天、+411% 的假交易）
 *   3. 前视偏差（特征不得读取信号日当天及以后的价格数据）
 */
'use strict';
const path = require('path');
const fs = require('fs');
const ROOT = path.join(__dirname, '..', '..');
const engine = require('../backtest/engine');
const BS = require('../strategy/block');
const SS = require('../strategy/stock');
const RU = require('../strategy/rules');
const M = require('../lib/metrics');
const S = require('../lib/stats');
const config = require('../config');

let pass = 0, fail = 0;
const failures = [];
function ok(cond, name, extra) {
  if (cond) { pass++; }
  else { fail++; failures.push(name + (extra ? '  → ' + extra : '')); }
}
function near(a, b, tol, name) { ok(Math.abs(a - b) <= tol, name, `got ${a}, want ${b}±${tol}`); }

console.log('--- 1. 数据完整性 ---');
const D = engine.load();
const { blockPanel, stockPanel, kline, members, calendar } = D;

ok(blockPanel.dates.length > 600, '板块面板交易日数 > 600', blockPanel.dates.length);
ok(Object.keys(blockPanel.blocks).length > 400, '板块数 > 400', Object.keys(blockPanel.blocks).length);
/* 日期必须严格升序且为交易日历子集（含日历之外的更新交易日） */
let sortedAsc = true;
for (let i = 1; i < blockPanel.dates.length; i++) if (blockPanel.dates[i] <= blockPanel.dates[i - 1]) sortedAsc = false;
ok(sortedAsc, '板块面板日期严格升序');
const calSet = new Set(calendar);
const inCal = blockPanel.dates.filter((d) => calSet.has(d)).length;
ok(inCal / blockPanel.dates.length > 0.9, '板块面板日期 90% 以上落在交易日历内', (inCal / blockPanel.dates.length * 100).toFixed(1) + '%');

/* K 线：索引升序、OHLC 关系合法 */
let badIdx = 0, badOhlc = 0, checkedBars = 0;
for (const code of Object.keys(kline.bars)) {
  const b = kline.bars[code];
  for (let i = 0; i < b.length; i++) {
    if (i > 0 && b[i][0] <= b[i - 1][0]) badIdx++;
    const [, o, c, h, l] = b[i];
    if (h < l || h < o || h < c || l > o || l > c) badOhlc++;
    checkedBars++;
  }
}
ok(badIdx === 0, 'K 线索引严格升序', `坏点 ${badIdx}`);
ok(badOhlc === 0, 'K 线 high/low 关系合法', `坏点 ${badOhlc}`);
console.log(`  （检查 ${checkedBars} 根 bar）`);

/* 交叉验证：问财 09:35 涨幅不得超过涨跌停幅度 */
const klIdxOf = new Map(kline.dates.map((d, i) => [d, i]));
let viol = 0, crossChecked = 0;
for (const code of Object.keys(stockPanel.codes).slice(0, 800)) {
  const s = stockPanel.codes[code];
  const bars = kline.bars[code];
  if (!bars) continue;
  const raw = code.replace(/^(sh|sz|bj)/, '');
  const limit = /^(60|00)/.test(raw) ? 10 : 20;
  const bmap = new Set(bars.map((x) => kline.dates[x[0]]));
  for (const slot of Object.keys(s.series)) {
    if (!slot.endsWith(' 09:35')) continue;
    const v = s.series[slot];
    if (v.chg == null || !bmap.has(slot.slice(0, 8))) continue;
    crossChecked++;
    if (Math.abs(v.chg) > limit + 0.6) viol++;
  }
}
ok(crossChecked > 100, '09:35 交叉验证样本数 > 100', crossChecked);
ok(viol === 0, '09:35 涨幅全部在涨跌停范围内（跨源一致性）', `越界 ${viol} 条`);

/* 成员关系：无未来函数（按日期分桶） */
const memDates = Object.keys(members.byDate);
ok(memDates.length > 80, '板块成员覆盖日期 > 80', memDates.length);
ok(memDates.every((d) => /^\d{8}$/.test(d)), '成员日期格式正确');

console.log('\n--- 2. 指标与统计工具 ---');
const s1 = M.summarize([{ ret: 10, date: '20240101' }, { ret: -5, date: '20240102' }, { ret: 5, date: '20240103' }], 't');
near(s1.n, 3, 0, 'summarize n');
near(s1.avg, 3.33, 0.01, 'summarize 均值');
near(s1.winRate, 66.7, 0.1, 'summarize 胜率');
near(s1.median, 5, 0.01, 'summarize 中位数');
near(s1.pf, 3, 0.01, 'summarize 盈亏比');
ok(M.summarize([], 'e').n === 0, 'summarize 空输入安全');

/* 分位数：定义为「严格强于它的样本占比」，故最强 = 0，最弱 = (n-1)/n */
const pr = BS.pctRank([1, 2, 3, 4, 5]);
ok(Math.abs(pr[4] - 0) < 1e-9, 'pctRank 最强值分位 = 0');
near(pr[0], 4 / 5, 1e-9, 'pctRank 最弱值分位 = (n-1)/n');
ok(pr[4] < pr[2] && pr[2] < pr[0], 'pctRank 单调递增（值越大分位越大）');
ok(Number.isNaN(BS.pctRank([1, NaN, 3])[1]), 'pctRank NaN 保持 NaN');

/* 自助法：CI 应覆盖真实均值；(0,1) 均匀噪声的 PBO 应接近 0.5 */
const rng = S.mulberry32(7);
const noise = Array.from({ length: 300 }, () => rng() * 2 - 1);
const ci = S.bootstrapMeanCI(noise, { iters: 800, seed: 3 });
ok(ci.lo <= S.mean(noise) && S.mean(noise) <= ci.hi, 'bootstrap CI 覆盖样本均值', JSON.stringify(ci));
const zero = noise.map((x) => x - S.mean(noise));
const pv = S.bootstrapPValue(zero, { iters: 800, seed: 4 });
ok(pv.p > 0.05, '中心化噪声的 p 值不显著（>0.05）', pv.p);

/* CSCV/PBO：纯噪声的 PBO 应偏高（≈0.5）；有真实信号的应偏低 */
const NCFG = 8, TOBS = 120;
const noiseMat = Array.from({ length: TOBS }, () => Array.from({ length: NCFG }, () => (rng() * 2 - 1)));
const pboNoise = S.cscvPBO(noiseMat, 10);
ok(pboNoise.pbo > 0.3, '纯噪声的 PBO 偏高（>0.3）', pboNoise.pbo);
const sigMat = Array.from({ length: TOBS }, (_, t) => Array.from({ length: NCFG }, (_, j) => (j === 3 ? 0.5 : 0) + (rng() * 2 - 1) * 0.1));
const pboSig = S.cscvPBO(sigMat, 10);
ok(pboSig.pbo < 0.3, '含稳定优势配置的 PBO 偏低（<0.3）', pboSig.pbo);
ok(pboNoise.nCombos === 252, 'CSCV 组合数 = C(10,5) = 252', pboNoise.nCombos);

console.log('\n--- 3. 板块特征无前视 ---');
/* 构造合成面板：只在 x 位置放数据；修改信号日当天的 chg 不应改变 i 当天的特征 */
function synth(nDays, nBlocks) {
  const dates = Array.from({ length: nDays }, (_, i) => `2024${String(Math.floor(i / 28) + 1).padStart(2, '0')}${String(i % 28 + 1).padStart(2, '0')}`);
  const blocks = {};
  for (let j = 0; j < nBlocks; j++) {
    const series = {};
    for (let i = 0; i < nDays; i++) series[dates[i]] = { chg: ((i * 7 + j * 13) % 21 - 10) / 2, vol: 100 + j, zt: j % 3, ma1: 100 + i, ma5: 100 + i, ma21: 50 + i };
    blocks['B' + j] = { code: 'B' + j, name: 'B' + j, type: '行业', series };
  }
  return { dates, blocks };
}
const sp = synth(120, 30);
const c1 = BS.buildBlockContext(sp);
const f1 = BS.blockFeatures(c1, 80);
const before = JSON.stringify(f1.pct[3]);
sp.blocks.B5.series[sp.dates[80]].chg = 999;   // 篡改「信号日当天」
const c2 = BS.buildBlockContext(sp);
const f2 = BS.blockFeatures(c2, 80);
ok(JSON.stringify(f2.pct[3]) === before, '篡改信号日当天涨幅不改变当日板块特征（无前视）');
sp.blocks.B5.series[sp.dates[79]].chg = 999;   // 篡改「昨日」
const c3 = BS.buildBlockContext(sp);
const f3 = BS.blockFeatures(c3, 80);
ok(JSON.stringify(f3.pct[3]) !== before, '篡改昨日涨幅会改变当日特征（对照，确认测试有效）');
/* cumRet 正确性 */
const ctx1 = BS.buildBlockContext(synth(20, 3));
const cr = BS.cumRet(ctx1, 5, 0, 3);
let manual = 1;
for (let k = 1; k <= 3; k++) manual *= 1 + ctx1.chg[(5 - k) * 3 + 0] / 100;
near(cr, (manual - 1) * 100, 1e-9, 'cumRet 与手算一致');
ok(Number.isNaN(BS.cumRet(ctx1, 2, 0, 5)), '窗口不足时 cumRet 返回 NaN');

console.log('\n--- 4. 卖出规则边界 ---');
function mkBars(closes, opens = null, highs = null, lows = null) {
  return closes.map((c, i) => [i, opens ? opens[i] : c, c, highs ? highs[i] : c * 1.02, lows ? lows[i] : c * 0.98]);
}
const flat = mkBars(Array.from({ length: 40 }, () => 10));
for (const rk of Object.keys(RU.RULES)) {
  const r = RU.simulate(flat, 5, rk, 10, 9.5, { maxHold: 15 });
  if (!rk.startsWith('hold')) {
    ok(r && r.hold <= 15, `${rk} 持有天数不超过 maxHold=15`, r ? `hold=${r.hold}` : 'null');
  }
}
const rEnd = RU.simulate(flat, 5, 'stop5', 10, 9.5, { maxHold: 15 });
near(rEnd.hold, 15, 0.001, '未触发时在 i0+maxHold 平仓（而非数据末尾）');
near(rEnd.exitPrice, 10, 0.001, '未触发时平仓价 = 最后一根收盘');
const rOne = RU.simulate(flat, 5, 'hold_1d_open', 10, 9.5, { maxHold: 15 });
near(rOne.hold, 1, 0.001, 'hold_1d_open 持有 1 日');
ok(RU.simulate(flat, flat.length - 1, 'hold_1d_open', 10, 9.5, { maxHold: 15 }) === null, '末根无后续交易日时返回 null');
/* 收益上界：单日持有不可能超过涨停幅度 */
const up = mkBars(Array.from({ length: 10 }, () => 10), Array.from({ length: 10 }, () => 10));
up[6] = [6, 11, 11, 11, 11];
const rUp = RU.simulate(up, 5, 'hold_1d_open', 10, 9.5, { maxHold: 15 });
ok(rUp && RU.netReturn(10, rUp.exitPrice, config.cost) < 10.5, '单日持有收益不超过涨停幅度', rUp ? RU.netReturn(10, rUp.exitPrice, config.cost).toFixed(2) : 'null');
/* 成本方向 */
ok(RU.netReturn(10, 10, config.cost) < 0, '平价卖出时净收益为负（含成本）');
const upDown = RU.simulate(flat, 5, 'stop5', 10, 9.5, { maxHold: 15, hardStopLoss: -99 });
ok(upDown !== null, '禁用硬止损时规则仍可运行');

console.log('\n--- 5. 个股层判定 ---');
const f = { code: 'sh600000', name: 'X', main: true, limit: 9.5, chg0935: 5, chg0933: 3, flow0935: 1, dde0935: 1, pd1Chg: 8, pd1Dde: 1, pd1Heat: 100, pd2Chg: 2, mv: 1e10, rank: 100, rankBase: 5000, isLimit0935: false };
const r1 = SS.evaluateStockV11(f, config.stock, { blockOk: true, rankInBlock: 2, openGapPct: 1 });
ok(r1.hit, '标准样本应命中', JSON.stringify(r1.checks));
ok(r1.checks.tradeable, '09:35 未涨停时 tradeable 为真');
const fSealed = Object.assign({}, f, { chg0935: 9.8, isLimit0935: true });
const r2 = SS.evaluateStockV11(fSealed, config.stock, { blockOk: true, rankInBlock: 2, openGapPct: 1 });
ok(!r2.checks.tradeable, '09:35 已封板时 tradeable 为假（双曲线拆分生效）');
const r3 = SS.evaluateStockV11(f, config.stock, { blockOk: true, rankInBlock: 2, openGapPct: 6 });
ok(!r3.checks.aboveOpen, '09:35 涨幅低于开盘跳空时 not aboveOpen');
const r4 = SS.evaluateStockV11(f, config.stock, { blockOk: false, rankInBlock: 2, openGapPct: 1 });
ok(!r4.hit, '板块不通过时个股不命中');
const r5 = SS.evaluateStockV11(f, { ...config.stock, limitBuffer: 1 }, { blockOk: true, rankInBlock: 2, openGapPct: 1 });
ok(r5.checks.tradeable, '涨停缓冲设置后判定仍成立');

console.log('\n--- 6. 回测引擎端到端（小样本） ---');
const res = engine.run({ blockMode: 'all', startDate: '20240101', endDate: '20240630' });
ok(res.trades.length >= 0, '小样本回测可运行');
let maxViol = 0, tooLong = 0;
for (const t of res.trades) {
  for (const rk of Object.keys(t.ruleRet)) {
    const r = t.ruleRet[rk];
    if (r == null) continue;
    const h = t.ruleHold[rk];
    if (h > config.rules.maxHold) tooLong++;
    const limitPct = t.main ? 10 : 20;
    if (r > limitPct * config.rules.maxHold + 5) maxViol++;
  }
}
ok(tooLong === 0, '所有交易持有天数 ≤ maxHold', tooLong);
ok(maxViol === 0, '没有超出理论上界的收益（脏数据防线）', maxViol);
console.log(`  （小样本回测 ${res.trades.length} 笔）`);

console.log(`\n===== 自检结果：${pass} 通过 / ${fail} 失败 =====`);
if (fail) { console.log('失败项：'); failures.forEach((x) => console.log('  ✗ ' + x)); process.exit(1); }
