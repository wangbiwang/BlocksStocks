/**
 * 观点检验：「只关注 涨停 / 缩量 / 放量 三个指标，缩量找买点，放量找卖点」——对吗？
 *
 * 把这个说法拆成 4 个可独立证伪的子命题：
 *   P1  涨停本身有信息量吗？            → 涨停后买、持有 1/3/5 日，vs 全市场基准
 *   P2  缩量找买点：涨停里缩量的更好？   → 涨停日按量比分档，看前瞻收益是否单调
 *   P3  放量找卖点：上升趋势中放量要跑？ → 趋势中按量比分档，看前瞻收益是否走低
 *   P4  只靠这三个够吗？                → 缩量涨停 vs 同池同数量随机的配对增量
 *
 * 口径（严格无前视、可执行）：
 *   · 信号用第 t 日收盘及以前的数据
 *   · 买入价 = 第 t+1 日开盘价；若 t+1 开盘即涨停（一字板）标记为买不进，单独统计
 *   · 卖出价 = 第 t+1 / t+3 / t+5 日收盘价
 *   · 量比 vr5 = 成交量[t] / mean(成交量[t-5..t-1])，已按个股自身均值归一，无需再做横截面处理
 *
 * 用法：node v11/research/volume-limitup.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const engine = require('../backtest/engine');
const S = require('../lib/stats');

const OUTDIR = path.join(ROOT, 'v11', 'reports');
if (!fs.existsSync(OUTDIR)) fs.mkdirSync(OUTDIR, { recursive: true });

const { kline } = engine.load();
const dates = kline.dates;
const DIX = new Map(dates.map((d, i) => [d, i]));
console.log(`K 线：${Object.keys(kline.bars).length} 只，${dates.length} 个交易日（${dates[0]} → ${dates[dates.length - 1]}）`);
const probe = kline.bars[Object.keys(kline.bars)[0]][0];
if (probe.length < 6) { console.error('✗ K 线缺少成交量（第6位）。请先重跑 v11/data/fetch-kline.js'); process.exit(1); }

/* ── 量比分档（固定阈值，便于解读） ── */
const BUCKETS = [
  { key: '极度缩量 vr5<0.5', lo: 0, hi: 0.5 },
  { key: '缩量 0.5~0.8', lo: 0.5, hi: 0.8 },
  { key: '正常 0.8~1.5', lo: 0.8, hi: 1.5 },
  { key: '放量 1.5~2.5', lo: 1.5, hi: 2.5 },
  { key: '巨量 ≥2.5', lo: 2.5, hi: Infinity },
];
function bucketOf(vr) { for (let i = 0; i < BUCKETS.length; i++) if (vr >= BUCKETS[i].lo && vr < BUCKETS[i].hi) return i; return -1; }

const UNIV = ['全样本', '涨停日', '涨停且次日可买', '上升趋势中(近5日>+5%)', '涨停但次日买不进(一字板)'];

/* 累加器：key = univ|bucket|dateIdx → {n, s1, s3, s5} */
const agg = new Map();
function add(u, b, di, f1, f3, f5) {
  const k = u + '|' + b + '|' + di;
  let a = agg.get(k);
  if (!a) { a = { n: 0, s1: 0, s3: 0, s5: 0 }; agg.set(k, a); }
  a.n++; a.s1 += f1; a.s3 += f3; a.s5 += f5;
}
/* 配对检验用：涨停可买样本的明细（并行数组，省内存） */
const lim = { di: [], vr: [], f3: [], up: [] };   // up=1 表示处在上升趋势中
/* 配对检验用：上升趋势中样本的明细（用于检验「缩量找买点」最公平的版本） */
const upr = { di: [], vr: [], f3: [] };

let rows = 0, noVol = 0;
for (const code of Object.keys(kline.bars)) {
  const bars = kline.bars[code];
  const raw = code.replace(/^(sh|sz|bj)/, '');
  const limitPct = /^(60|00)/.test(raw) ? 10 : 20;
  const sealThr = limitPct - 0.3;
  const L = bars.length;
  for (let t = 21; t < L - 6; t++) {
    const vol = bars[t][5];
    if (!(vol > 0)) { noVol++; continue; }
    let vs = 0, vn = 0;
    for (let k = 1; k <= 5; k++) { const v = bars[t - k][5]; if (v > 0) { vs += v; vn++; } }
    if (vn < 5 || !(vs > 0)) continue;
    const vr5 = vol / (vs / vn);
    if (!Number.isFinite(vr5) || vr5 <= 0) continue;

    const c = bars[t][2], pc = bars[t - 1][2];
    if (!(pc > 0)) continue;
    const chg = (c / pc - 1) * 100;
    const isLimit = chg >= sealThr && Math.abs(bars[t][2] - bars[t][3]) < 1e-6;

    const e = bars[t + 1][1];
    if (!(e > 0)) continue;
    const limitPrice = c * (1 + limitPct / 100);
    const buyable = e < limitPrice * 0.999;
    const f1 = (bars[t + 1][2] / e - 1) * 100;
    const f3 = (bars[t + 3][2] / e - 1) * 100;
    const f5 = (bars[t + 5][2] / e - 1) * 100;
    if (!Number.isFinite(f1) || !Number.isFinite(f3) || !Number.isFinite(f5)) continue;

    const di = bars[t][0];
    const b = bucketOf(vr5);
    if (b < 0) continue;
    const c5 = bars[t - 5][2]; if (!(c5 > 0)) continue;
    const ret5 = (c / c5 - 1) * 100;
    let ma5 = 0; for (let k = 0; k < 5; k++) ma5 += bars[t - k][2]; ma5 /= 5;
    const uptrend = ret5 > 5 && c > ma5;

    rows++;
    add(0, b, di, f1, f3, f5);                       // 全样本
    if (isLimit) {
      add(1, b, di, f1, f3, f5);                     // 涨停日
      if (buyable) {
        add(2, b, di, f1, f3, f5);                   // 涨停且可买
        lim.di.push(di); lim.vr.push(vr5); lim.f3.push(f3); lim.up.push(uptrend ? 1 : 0);
      } else {
        add(4, b, di, f1, f3, f5);                   // 涨停但次日买不进（一字板）
      }
    }
    if (uptrend) {
      add(3, b, di, f1, f3, f5);          // 上升趋势中
      upr.di.push(di); upr.vr.push(vr5); upr.f3.push(f3);
    }
  }
}
console.log(`扫描 ${rows} 个（个股,交易日）样本，${noVol} 条因成交量缺失跳过；涨停且可买 ${lim.di.length} 条\n`);

/* ── 汇总：每个 (univ,bucket) 的逐日均值 → 聚类 t ── */
function collect(univ, bucket, field) {
  const byDay = new Map();
  for (const [k, a] of agg) {
    const p = k.split('|');
    if (+p[0] !== univ || +p[1] !== bucket) continue;
    const v = field === 'f1' ? a.s1 / a.n : field === 'f3' ? a.s3 / a.n : a.s5 / a.n;
    byDay.set(+p[2], v);
  }
  return [...byDay.values()];
}
const FORWARD = process.argv.includes('--f5') ? 'f5' : process.argv.includes('--f1') ? 'f1' : 'f3';
const HLABEL = FORWARD === 'f1' ? '持有到T+1收盘' : FORWARD === 'f5' ? '持有到T+5收盘' : '持有到T+3收盘';

function statLine(v) {
  if (v.length < 20) return { n: v.length, mean: null, t: null, win: null };
  const t = S.clusterT(v);
  return { n: v.length, mean: t.mean, t: t.t, win: v.filter((x) => x > 0).length / v.length * 100 };
}

console.log(`═══ P1/P2/P3：按量比分档的前瞻收益（${HLABEL}，按交易日聚类）═══`);
const table = [];
for (let u = 0; u < UNIV.length; u++) {
  console.log(`\n【${UNIV[u]}】`);
  console.log('  量比档'.padEnd(20) + '交易日n'.padEnd(10) + '均收益%'.padEnd(11) + '胜率%'.padEnd(9) + 't'.padEnd(8) + '日均样本数');
  for (let b = 0; b < BUCKETS.length; b++) {
    const v = collect(u, b, FORWARD);
    const st = statLine(v);
    let tot = 0, cnt = 0;
    for (const [k, a] of agg) { const p = k.split('|'); if (+p[0] === u && +p[1] === b) { tot += a.n; cnt++; } }
    table.push({ univ: UNIV[u], bucket: BUCKETS[b].key, ...st, samples: tot, avgPerDay: cnt ? +(tot / cnt).toFixed(1) : 0 });
    if (!st.mean) { console.log('  ' + BUCKETS[b].key.padEnd(20) + `n=${v.length} 样本不足`); continue; }
    console.log('  ' + BUCKETS[b].key.padEnd(20) +
      String(st.n).padEnd(10) + st.mean.toFixed(3).padEnd(11) + st.win.toFixed(1).padEnd(9) +
      st.t.toFixed(2).padEnd(8) + (cnt ? (tot / cnt).toFixed(1) : 0));
  }
}

/* ── P4：缩量涨停是否提供「增量」信息（同池同数量随机做配对基准） ── */
console.log('\n═══ P4：缩量涨停的增量价值（配对检验）═══');
const byDayAll = new Map(), byDayLow = new Map();
for (let i = 0; i < lim.di.length; i++) {
  const d = lim.di[i];
  let a = byDayAll.get(d); if (!a) { a = []; byDayAll.set(d, a); } a.push(lim.f3[i]);
  if (lim.vr[i] < 0.8) { let b = byDayLow.get(d); if (!b) { b = []; byDayLow.set(d, b); } b.push(lim.f3[i]); }
}
const days = [...byDayAll.keys()].sort((a, b) => a - b);
const rng = S.mulberry32(20260920);
const diffS = [];
let nRule = 0, nBase = 0;
for (const d of days) {
  const pool = byDayAll.get(d);
  const rule = byDayLow.get(d);
  if (!rule || !rule.length || pool.length < rule.length) continue;
  const rm = rule.reduce((a, b) => a + b, 0) / rule.length;
  let bs = 0, R = 40;
  for (let r = 0; r < R; r++) {
    let s = 0;
    for (let t = 0; t < rule.length; t++) s += pool[Math.floor(rng() * pool.length)];
    bs += s / rule.length;
  }
  diffS.push({ date: dates[d], diff: rm - bs / R });
  nRule += rule.length; nBase += pool.length;
}
if (diffS.length >= 20) {
  const t = S.clusterT(diffS.map((x) => x.diff));
  const ruleDays = days.filter((d) => byDayLow.has(d));
  const rm = ruleDays.map((d) => { const a = byDayLow.get(d); return a.reduce((x, y) => x + y, 0) / a.length; });
  const bm = ruleDays.map((d) => { const a = byDayAll.get(d); return a.reduce((x, y) => x + y, 0) / a.length; });
  console.log(`  「涨停 + 缩量(vr5<0.8)」 vs 「涨停池内随机抽同样数量」`);
  console.log(`  有效交易日 ${diffS.length} 天；规则样本 ${nRule} 条 / 涨停池 ${nBase} 条`);
  console.log(`  规则组 ${HLABEL} 日均 ${S.mean(rm).toFixed(3)}%   全涨停池日均 ${S.mean(bm).toFixed(3)}%`);
  console.log(`  配对差值 ${t.mean >= 0 ? '+' : ''}${t.mean.toFixed(3)}  (t ${t.t.toFixed(2)})  → ${t.t > 2.5 ? '显著优于随机' : t.t < -2.5 ? '显著劣于随机' : '与随机无异'}`);
} else console.log('  有效交易日不足，无法配对');

/* ── P3 专项：上升趋势中的放量 ── */
console.log('\n═══ P3 专项：上升趋势中「放量」是否预示回落（配对检验）═══');
const upAll = new Map(), upHigh = new Map();
for (let i = 0; i < lim.di.length; i++) {
  if (!lim.up[i]) continue;
  const d = lim.di[i];
  let a = upAll.get(d); if (!a) { a = []; upAll.set(d, a); } a.push(lim.f3[i]);
  if (lim.vr[i] >= 1.5) { let b = upHigh.get(d); if (!b) { b = []; upHigh.set(d, b); } b.push(lim.f3[i]); }
}
const d2 = [];
for (const [d, pool] of upAll) {
  const rule = upHigh.get(d);
  if (!rule || !rule.length || pool.length < rule.length) continue;
  const rm = rule.reduce((a, b) => a + b, 0) / rule.length;
  let bs = 0, R = 40;
  for (let r = 0; r < R; r++) { let s = 0; for (let t = 0; t < rule.length; t++) s += pool[Math.floor(rng() * pool.length)]; bs += s / rule.length; }
  d2.push(rm - bs / R);
}
if (d2.length >= 20) {
  const t = S.clusterT(d2);
  console.log(`  「(涨停+趋势中) 且 放量(vr5≥1.5)」 vs 同池随机：差值 ${t.mean >= 0 ? '+' : ''}${t.mean.toFixed(3)} (t ${t.t.toFixed(2)}, n=${d2.length} 天)`);
  console.log(`  → ${t.t < -2.5 ? '放量确实预示后续走弱，支持「放量找卖点」' : t.t > 2.5 ? '放量后反而更强，不支持' : '与随机无异，无证据支持'}`);
} else console.log('  样本不足');

/* ── P2b：「上升趋势中 + 缩量」是否提供增量（这是「缩量找买点」最公平的版本） ── */
console.log('\n═══ P2b：上升趋势中「缩量」的增量价值（配对检验）═══');
function pairedTest(poolArr, rulePred, label) {
  const pool = new Map(), rule = new Map();
  for (let i = 0; i < poolArr.di.length; i++) {
    const d = poolArr.di[i];
    let a = pool.get(d); if (!a) { a = []; pool.set(d, a); } a.push(poolArr.f3[i]);
    if (rulePred(poolArr.vr[i])) { let b = rule.get(d); if (!b) { b = []; rule.set(d, b); } b.push(poolArr.f3[i]); }
  }
  const diffs = [], rMeans = [], pMeans = [];
  let nr = 0, np = 0;
  for (const [d, pl] of pool) {
    const rl = rule.get(d);
    if (!rl || !rl.length || pl.length < rl.length) continue;
    const rm = rl.reduce((a, b) => a + b, 0) / rl.length;
    let bs = 0; const R = 40;
    for (let r = 0; r < R; r++) { let s = 0; for (let t = 0; t < rl.length; t++) s += pl[Math.floor(rng() * pl.length)]; bs += s / rl.length; }
    diffs.push(rm - bs / R); rMeans.push(rm); pMeans.push(pl.reduce((a, b) => a + b, 0) / pl.length);
    nr += rl.length; np += pl.length;
  }
  if (diffs.length < 20) { console.log(`  ${label}: 有效交易日不足`); return null; }
  const t = S.clusterT(diffs);
  console.log(`  ${label}`);
  console.log(`    规则组 ${HLABEL} 日均 ${S.mean(rMeans).toFixed(3)}%   池整体 ${S.mean(pMeans).toFixed(3)}%`);
  console.log(`    有效交易日 ${diffs.length} 天，规则样本 ${nr} / 池 ${np}`);
  console.log(`    配对差值 ${t.mean >= 0 ? '+' : ''}${t.mean.toFixed(3)}  (t ${t.t.toFixed(2)})  → ${t.t > 2.5 ? '显著优于随机' : t.t < -2.5 ? '显著劣于随机' : '与随机无异'}`);
  return { label, nDays: diffs.length, diff: +t.mean.toFixed(4), t: +t.t.toFixed(2) };
}
const p2b = pairedTest(upr, (vr) => vr < 0.8, '「上升趋势中 且 缩量(vr5<0.8)」 vs 上升趋势池内随机');
const p2bDeep = pairedTest(upr, (vr) => vr < 0.5, '「上升趋势中 且 极度缩量(vr5<0.5)」 vs 上升趋势池内随机');

/* ── 稳健性：按年 ── */
console.log('\n═══ 按年拆分（涨停且可买，按量比档）═══');
const years = [...new Set(lim.di.map((d) => dates[d].slice(0, 4)))].sort();
const byY = new Map();
for (let i = 0; i < lim.di.length; i++) {
  const y = dates[lim.di[i]].slice(0, 4), b = bucketOf(lim.vr[i]);
  const k = `${y}|${b}`;
  let a = byY.get(k); if (!a) { a = []; byY.set(k, a); } a.push(lim.f3[i]);
}
console.log('  量比档'.padEnd(20) + years.map((y) => y.padEnd(16)).join(''));
for (let b = 0; b < BUCKETS.length; b++) {
  console.log('  ' + BUCKETS[b].key.padEnd(20) + years.map((y) => {
    const a = byY.get(`${y}|${b}`) || [];
    if (a.length < 30) return `n=${a.length}`.padEnd(16);
    return `${S.mean(a).toFixed(2)}% (${(a.filter((x) => x > 0).length / a.length * 100).toFixed(0)}%)`.padEnd(16);
  }).join(''));
}

/* ── 多重检验视角 ── */
const ts = table.filter((x) => x.t != null).map((x) => x.t);
console.log(`\n多重检验：共 ${ts.length} 组（${UNIV.length} 个样本域 × ${BUCKETS.length} 个量比档），` +
  `|t|>2.5 的 ${ts.filter((x) => Math.abs(x) > 2.5).length} 组（随机预期 ${(ts.length * 0.012).toFixed(2)} 组）`);

fs.writeFileSync(path.join(OUTDIR, 'volume-limitup.json'), JSON.stringify({
  generatedAt: new Date().toISOString(), forward: FORWARD, rowsScanned: rows,
  limitBuyable: lim.di.length, table,
  paired: diffS.length >= 20 ? { nDays: diffS.length, ...(() => { const t = S.clusterT(diffS.map((x) => x.diff)); return { diff: +t.mean.toFixed(4), t: +t.t.toFixed(2) }; })() } : null,
}, null, 2));
console.log('\n已写入 v11/reports/volume-limitup.json');
