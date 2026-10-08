/**
 * V11 盘前计划层 —— 自检（不依赖网络）
 *
 * 用法：node v11/test/plan-selftest.js
 *
 * 覆盖四类断言：
 *   1. 无前视：计划对象不得含分时槽位 / 未来槽位 / td 派生字段名
 *   2. 取数闸：dailySlotsUpto 必须丢弃分时槽位与晚于截止日的槽位
 *   3. 分档完备：gradeStatus 只返回 ok/weak/invalid/nodata 四值，缺失不判负
 *   4. 结构不变式：verifyPlan 必须保留全部计划标的（含 nodata）
 */
'use strict';

const assert = require('assert');
const NF = require('../plan/nofuture');
const R = require('../plan/rank');
const B = require('../plan/build');
const V = require('../plan/verify');
const U = require('../plan/universe');
const { PLAN_CFG } = require('../plan/config');

let pass = 0;
const failed = [];
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { failed.push({ name, msg: e.message }); console.log('  ✗ ' + name + ' :: ' + e.message); }
}

console.log('=== plan/nofuture ===');

ok('isPureDateSlot: 纯日期 true，分时 false', () => {
  assert.strictEqual(NF.isPureDateSlot('20240102'), true);
  assert.strictEqual(NF.isPureDateSlot('20240102 09:35'), false);
  assert.strictEqual(NF.isPureDateSlot('abcd'), false);
});

ok('dailySlotsUpto: 丢弃分时槽位与晚于截止日的槽位', () => {
  const series = {
    '20231229': { chg: 1 }, '20240102': { chg: 2 }, '20240103': { chg: 3 },
    '20240102 09:35': { chg: 9 }, '20240103 09:33': { chg: 9 },
  };
  const r = NF.dailySlotsUpto(series, '20240102');
  assert.deepStrictEqual(r.slots, ['20231229', '20240102']);
  assert.strictEqual(r.dropped.length, 3, '应丢弃 1 个未来槽位 + 2 个分时槽位');
});

ok('fieldAt: 分时槽位与未来槽位一律返回 null', () => {
  const series = { '20240102': { chg: 2 }, '20240103': { chg: 3 }, '20240103 09:35': { chg: 5 } };
  assert.deepStrictEqual(NF.fieldAt(series, '20240102', '20240102'), { chg: 2 });
  assert.strictEqual(NF.fieldAt(series, '20240103', '20240102'), null);
  assert.strictEqual(NF.fieldAt(series, '20240103 09:35', '20240103'), null);
});

ok('assertNoLookahead: 分时槽位抛错', () => {
  assert.throws(() => NF.assertNoLookahead({ x: { '20240103 09:35': 1 } }, '20240103'), /分时槽位/);
});

ok('assertNoLookahead: 未来/当日槽位抛错', () => {
  assert.throws(() => NF.assertNoLookahead({ x: { '20240103': 1 } }, '20240103'), /未来\/当日槽位/);
  assert.throws(() => NF.assertNoLookahead({ x: { '20240104': 1 } }, '20240103'), /未来\/当日槽位/);
});

ok('assertNoLookahead: td 派生字段名抛错', () => {
  assert.throws(() => NF.assertNoLookahead({ chg0935: 1 }, '20240103'), /td 派生字段/);
  assert.throws(() => NF.assertNoLookahead({ deep: { aboveOpen: true } }, '20240103'), /td 派生字段/);
});

ok('assertNoLookahead: 合法对象不抛错', () => {
  NF.assertNoLookahead({ sourceDate: '20240102', picks: [{ code: 'sh603099', pd1Chg: 10 }] }, '20240103');
});

console.log('=== plan/rank ===');

ok('tierScore: 边界取档正确', () => {
  const t = [{ max: 0.01, score: 6 }, { max: 0.02, score: 4 }, { max: Infinity, score: 0 }];
  assert.strictEqual(R.tierScore(t, 0.01), 6);
  assert.strictEqual(R.tierScore(t, 0.0100001), 4);
  assert.strictEqual(R.tierScore(t, 5), 0);
  assert.strictEqual(R.tierScore(t, null), 0);
});

ok('comparePicks: 字典序 板块内排名 > 分位档 > 涨幅', () => {
  const mk = (rb, rp, chg) => ({ rankInBlock: rb, scores: { rankPct: rp, mv: 0 }, pd1ChgNorm: chg, dde: 0, heat: 0 });
  const a = mk(1, 0, 1), b = mk(2, 6, 99);
  assert.ok(R.comparePicks(a, b) < 0, '板块内排名优先');
  const c = mk(2, 6, 1), d = mk(2, 4, 99);
  assert.ok(R.comparePicks(c, d) < 0, '分位档优先于涨幅');
  const e = mk(2, 6, 9), f = mk(2, 6, 1);
  assert.ok(R.comparePicks(e, f) < 0, '涨幅降序');
});

console.log('=== plan/verify · gradeStatus ===');
const gcfg = PLAN_CFG;

ok('gradeStatus: 无 09:35 → nodata', () => {
  assert.strictEqual(V.gradeStatus(null, gcfg).status, 'nodata');
  assert.strictEqual(V.gradeStatus({ chg0935: NaN }, gcfg).status, 'nodata');
});

ok('gradeStatus: 09:35 < 0 → invalid', () => {
  assert.strictEqual(V.gradeStatus({ chg0935: -0.5, delta: 0, aboveOpen: true }, gcfg).status, 'invalid');
});

ok('gradeStatus: 强势+站上开盘+未走弱 → ok', () => {
  assert.strictEqual(V.gradeStatus({ chg0935: 5, delta: 0, aboveOpen: true }, gcfg).status, 'ok');
});

ok('gradeStatus: 跌破开盘价 → weak', () => {
  assert.strictEqual(V.gradeStatus({ chg0935: 5, delta: 0, aboveOpen: false }, gcfg).status, 'weak');
});

ok('gradeStatus: aboveOpen=null（缺 K 线）不判负 → ok', () => {
  const r = V.gradeStatus({ chg0935: 5, delta: 0, aboveOpen: null }, gcfg);
  assert.strictEqual(r.status, 'ok');
  assert.ok(/open-unknown/.test(r.why));
});

ok('gradeStatus: delta 走弱 → weak', () => {
  assert.strictEqual(V.gradeStatus({ chg0935: 5, delta: -5, aboveOpen: true }, gcfg).status, 'weak');
});

ok('gradeStatus: delta 缺失不判负 → ok', () => {
  assert.strictEqual(V.gradeStatus({ chg0935: 5, delta: NaN, aboveOpen: true }, gcfg).status, 'ok');
});

console.log('=== plan/universe ===');

ok('evaluateBlockPreselect: blockCriteria 非 preselect → 抛错', () => {
  assert.throws(() => U.evaluateBlockPreselect({ blocks: {} }, 'x', '20240102', '20231229',
    Object.assign({}, PLAN_CFG, { blockCriteria: 'v8strong' })), /不可用于盘前计划/);
});

ok('forbidden 段默认全部关闭', () => {
  assert.strictEqual(PLAN_CFG.forbidden.requireFlowPositive, false);
  assert.strictEqual(PLAN_CFG.forbidden.requireMaAlignment, false);
  assert.strictEqual(PLAN_CFG.forbidden.amtMin, null);
});

console.log('=== plan/build · 端到端不变式 ===');

const env = B.getEnv();

ok('buildPlan: sourceDate 不在面板 → 抛错', () => {
  assert.throws(() => B.buildPlan('19990101', PLAN_CFG, env), /不在板块面板日期内/);
});

ok('buildPlan: 面板最后一天无次一交易日 → 抛错', () => {
  const last = env.blockPanel.dates[env.blockPanel.dates.length - 1];
  assert.throws(() => B.buildPlan(last, PLAN_CFG, env), /无次一交易日/);
});

const plan = B.buildPlan('20240815', PLAN_CFG, env);

ok('buildPlan: 无前视违规为 0', () => {
  assert.deepStrictEqual(NF.findLookahead(plan, plan.planDate), []);
});

ok('buildPlan: planDate = sourceDate 的次一交易日', () => {
  assert.strictEqual(plan.planDate, '20240816');
  assert.strictEqual(plan.sourceDate, '20240815');
});

ok('buildPlan: schema/元数据齐备', () => {
  assert.strictEqual(plan.schema, 2);
  assert.strictEqual(plan.noLookahead, true);
  assert.ok(Array.isArray(plan.blocks) && Array.isArray(plan.picks) && Array.isArray(plan.dropped));
  assert.ok(plan.meta.blocksCandidates >= plan.blocks.length);
});

ok('buildPlan: 每只 pick 都带 planType 与 invalidIf', () => {
  for (const p of plan.picks) {
    assert.ok(['突破', '跟随', '低吸'].includes(p.planType), 'planType 非法: ' + p.planType);
    assert.ok(typeof p.invalidIf === 'string' && p.invalidIf.length > 0, 'invalidIf 缺失');
  }
});

ok('buildPlan: picks 数不超过 maxBlocks × maxPicksPerBlock', () => {
  assert.ok(plan.picks.length <= PLAN_CFG.maxBlocks * PLAN_CFG.maxPicksPerBlock);
});

ok('buildPlan: 每只 pick 的 rankInBlock 不超上限', () => {
  for (const p of plan.picks) assert.ok(p.rankInBlock <= PLAN_CFG.rankInBlockMax, p.code + ' rankInBlock=' + p.rankInBlock);
});

const ver = V.verifyPlan(plan, plan.planDate, env, PLAN_CFG);

ok('verifyPlan: 保留全部计划标的（含 nodata）', () => {
  assert.strictEqual(ver.picks.length, plan.picks.length);
  for (const p of plan.picks) assert.ok(ver.picks.some((r) => r.code === p.code), '丢失标的 ' + p.code);
});

ok('verifyPlan: 分档计数自洽', () => {
  const { ok: a, weak: b, invalid: c, nodata: d } = ver.summary.counts;
  assert.strictEqual(a + b + c + d, ver.picks.length);
});

ok('verifyPlan: 每只标的 status 在四值域内', () => {
  for (const r of ver.picks) assert.ok(['ok', 'weak', 'invalid', 'nodata'].includes(r.status), r.code + ' status=' + r.status);
});

ok('verifyPlan: dataQuality 字段齐备', () => {
  for (const r of ver.picks) {
    assert.ok(Object.prototype.hasOwnProperty.call(r.dataQuality, 'noKline'));
    assert.ok(Object.prototype.hasOwnProperty.call(r.dataQuality, 'no0933'));
    assert.ok(Object.prototype.hasOwnProperty.call(r.dataQuality, 'deltaDegenerate'));
  }
});

console.log(`\n${pass} 项通过, ${failed.length} 项失败`);
if (failed.length) {
  for (const f of failed) console.error('  ✗ ' + f.name + ' :: ' + f.msg);
  process.exit(1);
}
