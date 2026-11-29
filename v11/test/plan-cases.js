/**
 * V11 盘前计划层 —— 四案例回归
 *
 * 用法：node v11/test/plan-cases.js
 *
 * 四案例是「回归硬约束」：新增的盘前策略必须在各自的计划夜就命中它们。
 * 同时断言：
 *   - 四条否决项（N1 资金流向>0 / N2 五线多头 / N3 市值≥50亿 / N4 td 板块口径）未被启用
 *   - 反过拟合：四案例之外必须仍有其他计划标的（防止把参数调到池子里只剩这四只）
 */
'use strict';

const assert = require('assert');
const B = require('../plan/build');
const V = require('../plan/verify');
const NF = require('../plan/nofuture');
const { PLAN_CFG } = require('../plan/config');
const { CASES } = require('../plan/cases');

let pass = 0;
const failed = [];
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { failed.push({ name, msg: e.message }); console.log('  ✗ ' + name + ' :: ' + e.message); }
}

const env = B.getEnv();
const results = [];

console.log('=== 四案例闸门 ===');
for (const c of CASES) {
  const plan = B.buildPlan(c.sourceDate, PLAN_CFG, env);
  const pick = plan.picks.find((p) => p.code === c.code);
  const ver = V.verifyPlan(plan, plan.planDate, env, PLAN_CFG);
  const vpick = ver.picks.find((p) => p.code === c.code);
  results.push({ c, plan, pick, ver, vpick });
  ok(`${c.name}(${c.code}) 在计划夜 ${c.sourceDate} 被命中`, () => {
    assert.ok(pick, `未命中：计划标的 ${plan.picks.map((p) => p.code).join(',') || '(空)'}`);
  });
}

console.log('=== 案例细节断言 ===');
for (const { c, plan, pick, ver, vpick } of results) {
  if (!pick) continue;
  ok(`${c.name}: planDate = ${c.planDate}`, () => assert.strictEqual(plan.planDate, c.planDate));
  ok(`${c.name}: 板块内排名 = ${c.rankInBlock}（去重后归属板块内的排名）`, () => {
    assert.strictEqual(pick.rankInBlock, c.rankInBlock);
    /* 各板块内的原始排名（去重前）也应与基准一致 */
    if (c.rankInBlockByBlock) {
      assert.ok(c.rankInBlockByBlock[pick.block] === pick.rankInBlock,
        `归属板块 ${pick.block} 的原始排名 ${c.rankInBlockByBlock[pick.block]} ≠ 报告值 ${pick.rankInBlock}`);
    }
  });
  ok(`${c.name}: 归一昨日涨幅 ${c.pd1Chg} 与基准一致`, () => {
    assert.ok(Math.abs(pick.pd1ChgNorm - c.pd1Chg) < 1e-6, `实际 ${pick.pd1ChgNorm}`);
  });
  ok(`${c.name}: 计划类型非空且为三值之一`, () => {
    assert.ok(['突破', '跟随', '低吸'].includes(pick.planType), pick.planType);
  });
  ok(`${c.name}: 计划对象无前视`, () => {
    assert.deepStrictEqual(NF.findLookahead(plan, plan.planDate), []);
  });
  ok(`${c.name}: 验证层保留该标的`, () => {
    assert.ok(vpick, '验证结果里丢失了该标的');
    assert.ok(['ok', 'weak', 'invalid', 'nodata'].includes(vpick.status));
  });
}

console.log('=== 否决项未启用（N1–N4） ===');
ok('N1 未要求「昨日资金流向 > 0」', () => {
  assert.strictEqual(PLAN_CFG.forbidden.requireFlowPositive, false);
  /* 四案例昨日资金流向全为负，若启用了该门槛，命中必然失败 */
  for (const { c, pick } of results) {
    if (!pick) continue;
    assert.ok(c.flow < 0, `${c.name} 基准资金流向应为负值（该条件是反面证据）`);
  }
});
ok('N2 未要求五线多头排列', () => {
  assert.strictEqual(PLAN_CFG.forbidden.requireMaAlignment, false);
});
ok('N3 市值下限未设（长白山 43.9 亿 < 50 亿，设了会漏）', () => {
  assert.strictEqual(PLAN_CFG.mvMin, null);
  const changbaishan = CASES.find((c) => c.name === '长白山');
  assert.ok(changbaishan.mv < 50e8, '长白山流通市值应低于 50 亿');
});
ok('N4 板块口径为 preselect（纯 pd1），非 v8strong / v9', () => {
  assert.strictEqual(PLAN_CFG.blockCriteria, 'preselect');
});
ok('N5 未启用成交额门槛（面板 amt 覆盖不足）', () => {
  assert.strictEqual(PLAN_CFG.forbidden.amtMin, null);
});

console.log('=== 反过拟合断言 ===');
ok('四案例之外仍有其他计划标的（池子未被调到只剩这四只）', () => {
  const caseCodes = new Set(CASES.map((c) => c.code));
  const others = results.flatMap(({ plan }) => plan.picks.map((p) => p.code)).filter((x) => !caseCodes.has(x));
  assert.ok(others.length > 0, '四个计划池里没有任何非案例标的 —— 过拟合风险极高');
  console.log(`        （四案例之外的计划标的共 ${others.length} 个）`);
});
ok('四案例之外的标的在全样本回放中占多数', () => {
  const R = require('../plan/replay');
  const res = R.replay({ quick: true });
  const caseCodes = new Set(CASES.map((c) => c.code));
  const total = res.trades.length;
  const caseTrades = res.trades.filter((t) => caseCodes.has(t.code)).length;
  assert.ok(total - caseTrades > caseTrades, `非案例标的 ${total - caseTrades} 应多于案例标的 ${caseTrades}`);
  console.log(`        （全样本计划标的 ${total} 个，其中案例标的 ${caseTrades} 个）`);
});

/* ================================================================
 * 成员面板新鲜度 —— 防止闸门因「离线成员面板陈旧」而静默通过
 *
 * 背景（2026-10-13 实测）：`block-members.json` 建于 2026-09-16，
 * 而 `v8/cache/20240515/stock/` 下 9/10 个板块目录是 2026-10-11 才写入的。
 * 结果该夜面板里只剩「房地产」1 个板块 → 板块间不存在竞争 → maxBlocks 截断逻辑
 * 根本没被执行，闸门「通过」是假通过（真实通路当夜有 10 个候选板块）。
 *
 * 不变式：每个案例夜，`block-members.json` 的板块数 == 缓存里「含 .json 的 <行业|概念>-* 目录」数。
 * 不成立即说明面板过期，应先执行 `node v11/data/build-members.js`。
 * ================================================================ */
console.log('=== 成员面板新鲜度（与 v8/cache 一致性） ===');
{
  const fsc = require('fs');
  const pth = require('path');
  const MEMBERS = require('../../v11/data/block-members.json');
  const CACHE = pth.join(__dirname, '..', '..', 'v8', 'cache');
  for (const c of CASES) {
    const stockDir = pth.join(CACHE, c.sourceDate, 'stock');
    let dirs = 0;
    if (fsc.existsSync(stockDir)) {
      for (const f of fsc.readdirSync(stockDir)) {
        const fp = pth.join(stockDir, f);
        if (!fsc.statSync(fp).isDirectory()) continue;
        const dash = f.indexOf('-');
        if (dash < 0) continue;
        const t = f.slice(0, dash);
        if (t !== '行业' && t !== '概念') continue;
        if (fsc.readdirSync(fp).some((x) => x.endsWith('.json'))) dirs++;
      }
    }
    const panel = Object.keys((MEMBERS.byDate || {})[c.sourceDate] || {}).length;
    ok(`${c.name} ${c.sourceDate}: 成员面板板块数 ${panel} == 缓存目录数 ${dirs}`, () => {
      assert.strictEqual(panel, dirs,
        `成员面板过期或漏解析（面板 ${panel} / 缓存 ${dirs}）—— 请先跑 node v11/data/build-members.js`);
      assert.ok(dirs > 0, '该案例夜没有任何成员目录，闸门无法检验板块层');
    });
  }
  /* 提示（不作为失败）：候选板块数 ≤ maxBlocks 时，该案例并未检验「板块数截断」 */
  for (const { c, plan } of results) {
    if (plan && plan.meta && plan.meta.blocksCandidates <= PLAN_CFG.maxBlocks) {
      console.log(`        ⚠ ${c.name} ${c.sourceDate} 候选板块 ${plan.meta.blocksCandidates} ≤ maxBlocks ${PLAN_CFG.maxBlocks}：该案例未检验板块数截断`);
    }
  }
}

console.log(`\n四案例命中 ${results.filter((r) => r.pick).length}/${CASES.length}`);
console.log(`${pass} 项通过, ${failed.length} 项失败`);
if (failed.length) {
  for (const f of failed) console.error('  ✗ ' + f.name + ' :: ' + f.msg);
  process.exit(1);
}
