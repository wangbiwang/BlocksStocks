/* 诊断：板块层各条件的逐日通过率与排名字段分布 */
'use strict';
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const engine = require('../backtest/engine');
const BS = require('../strategy/block');
const config = require('../config');

const { blockPanel } = engine.load();
const ctx = BS.buildBlockContext(blockPanel);
const { dates, T, N } = ctx;

console.log('板块数', N, '交易日', T);

/* 1. 排名字段分布 */
const rk = [], rb = [], rkPct = [];
for (let i = 0; i < T; i++) for (let j = 0; j < N; j++) {
  const r = ctx.rank935[i * N + j], b = ctx.rankBase935[i * N + j];
  if (r > 0) { rk.push(r); if (b > 0) { rb.push(b); rkPct.push(r / b); } }
}
rk.sort((a, b) => a - b); rb.sort((a, b) => a - b); rkPct.sort((a, b) => a - b);
const q = (a, p) => a[Math.floor(a.length * p)];
console.log(`\nrank935 样本 ${rk.length}  中位 ${q(rk, .5)}  p1 ${q(rk, .01)}  p5 ${q(rk, .05)}  max ${rk[rk.length - 1]}`);
console.log(`rankBase935 中位 ${q(rb, .5)}  min ${rb[0]}  max ${rb[rb.length - 1]}`);
console.log(`rank 分位(pct)  p1 ${q(rkPct, .01).toFixed(4)}  p5 ${q(rkPct, .05).toFixed(4)}  p10 ${q(rkPct, .1).toFixed(4)}  中位 ${q(rkPct, .5).toFixed(3)}`);

/* 2. 逐条件通过率（取若干代表性日期） */
const sampleDates = [80, 160, 240, 320, 400, 480, 560, 620];
const condNames = null;
console.log('\n各日期条件通过率（分子/分母=有数据的板块数）:');
for (const i of sampleDates) {
  if (i >= T) continue;
  const f = BS.blockFeatures(ctx, i);
  const { list } = BS.evaluateBlocks(ctx, i, config.block.modes.v11, f);
  const { list: listV9 } = BS.evaluateBlocks(ctx, i, config.block.modes.v9, f);
  let pass = {}, tot = 0;
  for (const rec of list) {
    const ch = rec.checks;
    let any = false;
    for (const k in ch) if (ch[k] !== true) { pass[k] = (pass[k] || 0) + 1; }
    if (Object.values(ch).every(Boolean)) any = true;
    if (Object.values(ch).some((v, idx) => true)) tot++;
  }
  const nV11 = list.filter((r) => Object.values(r.checks).every(Boolean)).length;
  const nV9 = listV9.filter((r) => Object.values(r.checks).every(Boolean)).length;
  console.log(`\n${dates[i]}  板块数 ${list.length}  v11 通过 ${nV11}  v9 通过 ${nV9}`);
  const cnt = {};
  for (const rec of list) for (const k in rec.checks) { if (rec.checks[k] === true) cnt[k] = (cnt[k] || 0) + 1; }
  const keys = Object.keys(list[0] ? list[0].checks : {});
  console.log('   通过计数: ' + keys.map((k) => `${k}=${cnt[k] || 0}`).join('  '));
}

/* 3. 各条件整体的逐日通过率均值 */
console.log('\n全局条件通过率（对全部板块·日期取均值）:');
const acc = {};
let cells = 0;
for (let i = 61; i < T - 6; i++) {
  const f = BS.blockFeatures(ctx, i);
  const { list } = BS.evaluateBlocks(ctx, i, config.block.modes.v11, f);
  for (const rec of list) for (const k in rec.checks) { acc[k] = (acc[k] || 0) + (rec.checks[k] === true ? 1 : 0); }
  cells += list.length;
}
for (const k of Object.keys(acc)) console.log(`  ${k.padEnd(16)} ${(acc[k] / cells * 100).toFixed(1)}%`);
console.log('  组合(全部为真)', (() => {
  let p = 0, c = 0;
  for (let i = 61; i < T - 6; i++) {
    const f = BS.blockFeatures(ctx, i);
    const { list } = BS.evaluateBlocks(ctx, i, config.block.modes.v11, f);
    for (const rec of list) { c++; if (Object.values(rec.checks).every(Boolean)) p++; }
  }
  return (p / c * 100).toFixed(2) + '%';
})());

/* 4. 若改用分位数口径，瞬时排名不同阈值的入选数 */
console.log('\n瞬时排名口径对比（每日入选板块数中位）:');
for (const thr of [5, 20, 50, 100, 0.05, 0.02, 0.01]) {
  const per = [];
  for (let i = 61; i < T - 6; i++) {
    let c = 0;
    for (let j = 0; j < N; j++) {
      const r = ctx.rank935[i * N + j], b = ctx.rankBase935[i * N + j];
      if (!(r > 0 && b > 0)) continue;
      if (thr < 1 ? (r / b) <= thr : r <= thr) c++;
    }
    per.push(c);
  }
  per.sort((a, b) => a - b);
  console.log(`  阈值 ${String(thr).padEnd(6)} 每日入选中位 ${per[Math.floor(per.length / 2)]}  均值 ${(per.reduce((a, b) => a + b, 0) / per.length).toFixed(1)}`);
}
