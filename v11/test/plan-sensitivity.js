/**
 * V11 盘前计划层 —— 参数敏感性扫描
 *
 * 用法：node v11/test/plan-sensitivity.js  [--quick]
 *
 * 回答一个问题：**哪些参数一动就会改变四案例的命中**？
 * 凡是「一动就翻车」的参数，说明四案例对该参数有强约束 —— 该参数不可信、不应用来调优。
 *
 * 同时对每个配置跑一次全样本回放，输出：可成交笔数、胜率、均收益、分档区分度（ok−invalid）。
 */
'use strict';

const B = require('../plan/build');
const R = require('../plan/replay');
const { PLAN_CFG } = require('../plan/config');
const { CASES } = require('../plan/cases');

const QUICK = process.argv.includes('--quick');

const VARIANTS = [
  { name: '基线（mvMax 500 亿 / 分位不设门槛 / 3×3）', cfg: {} },
  { name: 'mvMax 200 亿（无数据支持，验证会漏谁）', cfg: { mvMax: 200e8 } },
  { name: 'mvMax 1000 亿（把 >1000 亿的劣质区间放进来）', cfg: { mvMax: 1000e8 } },
  { name: 'mvMax null（完全不设市值门槛）', cfg: { mvMax: null } },
  { name: 'blockRankOrChgPctMax 0.03（给板块层加裕度）', cfg: { blockRankOrChgPctMax: 0.03 } },
  { name: 'blockRankOrChgPctMax 0.05', cfg: { blockRankOrChgPctMax: 0.05 } },
  { name: 'rankInBlockMax 3（收紧）', cfg: { rankInBlockMax: 3 } },
  { name: 'rankInBlockMax 10（放宽）', cfg: { rankInBlockMax: 10 } },
  { name: 'maxPicksPerBlock 1', cfg: { maxPicksPerBlock: 1 } },
  { name: 'maxPicksPerBlock 5', cfg: { maxPicksPerBlock: 5 } },
  { name: 'maxBlocks 1', cfg: { maxBlocks: 1 } },
  { name: 'maxBlocks 5', cfg: { maxBlocks: 5 } },
  { name: 'pd1ChgMin 5（放宽昨日强度）', cfg: { pd1ChgMin: 5 } },
  { name: 'pd1ChgMin 9.5（只在涨停上出手）', cfg: { pd1ChgMin: 9.5 } },
  { name: 'heatMax null（不设热度上限）', cfg: { heatMax: null } },
  { name: 'requireDdePositive false（不要求资金）', cfg: { requireDdePositive: false } },
];

function runVariant(v) {
  const cfg = Object.assign({}, PLAN_CFG, v.cfg);
  cfg.grade = Object.assign({}, PLAN_CFG.grade);
  cfg.forbidden = Object.assign({}, PLAN_CFG.forbidden);

  const env = B.getEnv();
  const hits = [];
  for (const c of CASES) {
    const plan = B.buildPlan(c.sourceDate, cfg, env);
    hits.push(plan.picks.some((p) => p.code === c.code) ? 1 : 0);
  }
  const res = R.replay({ env, cfg, quick: QUICK });
  const p = res.pooled;
  const caseCodes = new Set(CASES.map((c) => c.code));
  const nonCase = res.trades.filter((t) => !caseCodes.has(t.code)).length;

  return {
    name: v.name,
    caseHits: hits.reduce((a, b) => a + b, 0),
    caseDetail: hits.join(''),
    tradable: p.picksTradable,
    winRate: p.all.winRate, mean: p.all.avg, median: p.all.median, maxDD: p.all.maxDD,
    okMean: p.tierSpread.okMean, invalidMean: p.tierSpread.invalidMean,
    spread: p.tierSpread.pairedMeanDiff, spreadT: p.tierSpread.pairedT,
    clusterT: p.clusterT.all,
    nonCaseTrades: nonCase,
    daysPlanned: p.daysPlanned,
  };
}

function main() {
  console.log('=== 盘前计划层 参数敏感性 ===');
  console.log('（caseDetail 四位依次为 长白山/我爱我家/大众交通/深圳华强，1=命中）\n');
  const rows = [];
  for (const v of VARIANTS) {
    process.stdout.write(`  运行 ${v.name} ... `);
    const r = runVariant(v);
    rows.push(r);
    console.log(`案例 ${r.caseHits}/4 (${r.caseDetail})  可成交 ${r.tradable}  胜率 ${r.winRate}%  均 ${r.mean}%`);
  }

  const pad = (s, n) => String(s).padEnd(n);
  console.log('\n' + pad('配置', 44) + pad('案例', 6) + pad('明细', 6) + pad('可成交', 8) + pad('计划日', 8)
    + pad('胜率%', 8) + pad('均值%', 8) + pad('中位%', 8) + pad('回撤%', 8) + pad('ok−inv', 8) + pad('t', 7) + pad('非案例', 7));
  console.log('-'.repeat(130));
  for (const r of rows) {
    console.log(pad(r.name, 44) + pad(r.caseHits + '/4', 6) + pad(r.caseDetail, 6) + pad(r.tradable, 8) + pad(r.daysPlanned, 8)
      + pad(r.winRate, 8) + pad(r.mean, 8) + pad(r.median, 8) + pad(r.maxDD, 8)
      + pad(r.spread === null ? '-' : r.spread, 8) + pad(r.spreadT === null ? '-' : r.spreadT, 7) + pad(r.nonCaseTrades, 7));
  }

  const broken = rows.filter((r) => r.caseHits !== 4);
  console.log('\n【结论】');
  if (!broken.length) {
    console.log('  所有变体都保持四案例 4/4 —— 说明四案例不是只靠某一个参数卡住的。');
  } else {
    console.log('  以下参数一动就会漏掉历史案例（该参数对四案例有强约束，不可用于调优）：');
    for (const r of broken) console.log(`    - ${r.name} → 命中 ${r.caseHits}/4 (${r.caseDetail})`);
  }
  const fs = require('fs');
  const path = require('path');
  const out = path.join(__dirname, '..', 'reports', 'plan-sensitivity.json');
  if (!fs.existsSync(path.dirname(out))) fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify({ generatedAt: new Date().toISOString(), quick: QUICK, rows }, null, 2), 'utf8');
  console.log('\n结果已写入 ' + out);
}

if (require.main === module) main();
module.exports = { VARIANTS, runVariant };
