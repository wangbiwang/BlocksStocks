/* 对照实验：随机选择 k 个板块，看分位指标是否无偏（应为 ≈0.5） */
'use strict';
const path = require('path');
const engine = require('../backtest/engine');
const BS = require('../strategy/block');
const S = require('../lib/stats');
const config = require('../config');

const { blockPanel } = engine.load();
const ctx = BS.buildBlockContext(blockPanel);
const { dates, T, N } = ctx;
const H = 3;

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

const rng = S.mulberry32(20260915);
const iList = [];
const pctl = new Map();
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

/* 对照组：每日随机选 k 个「有完整窗口数据」的板块 */
console.log('每日随机选 k 个板块的分位均值（应 ≈0.5）:');
for (const k of [1, 2, 5, 10, 30]) {
  const per = [];
  for (const i of iList) {
    const pc = pctl.get(i);
    const pool = [];
    for (let j = 0; j < N; j++) if (Number.isFinite(pc[j])) pool.push(j);
    if (!pool.length) continue;
    let s = 0;
    for (let t = 0; t < k; t++) s += pc[pool[Math.floor(rng() * pool.length)]];
    per.push(s / k);
  }
  const t = S.clusterT(per);
  console.log(`  k=${String(k).padEnd(3)} 分位 ${t.mean.toFixed(4)}  t ${t.t.toFixed(2)}  n=${per.length}`);
}

/* 对照组 2：随机选「当日涨幅最高的前 k 个」（复现 V9 的瞬时热度逻辑，随机打乱后） */
console.log('\n按当日「昨日涨幅」排序选前 k 个（检验动量方向）:');
for (const k of [1, 5, 10, 30]) {
  const top = [], bot = [];
  for (const i of iList) {
    const arr = [];
    for (let j = 0; j < N; j++) {
      const c = ctx.chg[(i - 1) * N + j];
      const pc = pctl.get(i)[j];
      if (Number.isFinite(c) && Number.isFinite(pc)) arr.push({ j, c, pc });
    }
    if (arr.length < k * 2) continue;
    arr.sort((a, b) => b.c - a.c);
    top.push(arr.slice(0, k).reduce((a, b) => a + b.pc, 0) / k);
    bot.push(arr.slice(-k).reduce((a, b) => a + b.pc, 0) / k);
  }
  const tTop = S.clusterT(top), tBot = S.clusterT(bot);
  console.log(`  k=${String(k).padEnd(3)} 昨日涨幅最强组 分位 ${tTop.mean.toFixed(4)} (t ${tTop.t.toFixed(2)})   最弱组 ${tBot.mean.toFixed(4)} (t ${tBot.t.toFixed(2)})`);
}

/* 对照组 3：多周期动量（3 日累计）分组 */
console.log('\n按「前 3 日累计涨幅」排序分 5 档的 前瞻3日分位:');
const buckets = [[], [], [], [], []];
for (const i of iList) {
  const arr = [];
  for (let j = 0; j < N; j++) {
    let p = 1; let ok = true;
    for (let k = 1; k <= 3; k++) { const v = ctx.chg[(i - k) * N + j]; if (!Number.isFinite(v)) { ok = false; break; } p *= 1 + v / 100; }
    const pc = pctl.get(i)[j];
    if (ok && Number.isFinite(pc)) arr.push({ j, c: (p - 1) * 100, pc });
  }
  if (arr.length < 25) continue;
  arr.sort((a, b) => a.c - b.c);
  const per = Math.floor(arr.length / 5);
  for (let bkt = 0; bkt < 5; bkt++) {
    const seg = arr.slice(bkt * per, bkt === 4 ? arr.length : (bkt + 1) * per);
    if (seg.length) buckets[bkt].push(seg.reduce((a, x) => a + x.pc, 0) / seg.length);
  }
}
buckets.forEach((b, idx) => {
  const t = S.clusterT(b);
  console.log(`  档 ${idx + 1}（${idx === 0 ? '最弱' : idx === 4 ? '最强' : ''}）分位 ${t.mean.toFixed(4)}  t ${t.t.toFixed(2)}  n=${b.length}`);
});

/* ── 决定性对照：在「同一个可评估集合」内随机抽，得到该集合的无偏基准 ── */
console.log('\n【关键对照】在「3日和5日累计涨幅均可算」的可评估集合内随机抽 k 个:');
console.log('  （这排除了"数据完整子集本身分位偏低"的偏差）');
const rng2 = S.mulberry32(31337);
const baseByK = {};
for (const k of [1, 3, 10, 30]) baseByK[k] = [];
const strongestByK = {};
for (const k of [1, 3, 10, 30]) strongestByK[k] = [];
for (const i of iList) {
  const pc = pctl.get(i);
  const elig = [];
  for (let j = 0; j < N; j++) {
    let p3 = 1, p5 = 1, ok = true;
    for (let t = 1; t <= 5; t++) {
      const v = ctx.chg[(i - t) * N + j];
      if (!Number.isFinite(v)) { ok = false; break; }
      p5 *= 1 + v / 100;
      if (t <= 3) p3 *= 1 + v / 100;
    }
    if (!ok || !Number.isFinite(pc[j])) continue;
    elig.push({ j, c3: (p3 - 1) * 100, pc: pc[j] });
  }
  if (elig.length < 30) continue;
  for (const k of [1, 3, 10, 30]) {
    if (elig.length < k) continue;
    let s = 0;
    for (let t = 0; t < k; t++) s += elig[Math.floor(rng2() * elig.length)].pc;
    baseByK[k].push(s / k);
  }
  const ranked = elig.slice().sort((a, b) => b.c3 - a.c3);
  for (const k of [1, 3, 10, 30]) {
    if (ranked.length < k) continue;
    strongestByK[k].push(ranked.slice(0, k).reduce((a, b) => a + b.pc, 0) / k);
  }
}
console.log('  k     可评估集合内随机基准        现价3日动量最强组      差值');
for (const k of [1, 3, 10, 30]) {
  if (!baseByK[k].length) continue;
  const tb = S.clusterT(baseByK[k]), ts = S.clusterT(strongestByK[k]);
  console.log(`  ${String(k).padEnd(4)} ${tb.mean.toFixed(4)} (t ${tb.t.toFixed(1)}, n=${tb.n})      ${ts.mean.toFixed(4)} (t ${ts.t.toFixed(1)})      ${(ts.mean - tb.mean >= 0 ? '+' : '')}${(ts.mean - tb.mean).toFixed(4)}`);
}
