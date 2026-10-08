/**
 * V11 盘前计划层 —— 历史回放
 *
 * 在个股面板覆盖到的每个「计划夜」上生成一份计划，再用次一交易日验证，汇总统计。
 *
 * 内置四案例闸门（默认开启）：四个历史龙头在各自计划夜必须被命中，任一未命中即整体失败退出。
 * —— 它们的作用是「不得漏」的回归约束，不是优化目标；参数的正经调优样本是本文件的配对集合。
 *
 * 用法：
 *   node v11/plan/replay.js                  # 全区间 + 四案例闸门
 *   node v11/plan/replay.js --quick          # 跳过自助法
 *   node v11/plan/replay.js --no-gate        # 关闭四案例闸门（只看统计）
 *   node v11/plan/replay.js --from 20250101 --to 20260915
 */
'use strict';

const path = require('path');
const B = require('./build');
const V = require('./verify');
const { PLAN_CFG } = require('./config');
const { CASES } = require('./cases');
const metrics = require('../lib/metrics');
const stats = require('../lib/stats');

const QUICK = process.argv.includes('--quick');
const GATE = !process.argv.includes('--no-gate');
function argVal(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : null;
}

/** 浅合并 + grade 段深合并 */
function mergeCfg(override) {
  const cfg = Object.assign({}, PLAN_CFG, override || {});
  cfg.grade = Object.assign({}, PLAN_CFG.grade, (override && override.grade) || {});
  cfg.forbidden = Object.assign({}, PLAN_CFG.forbidden, (override && override.forbidden) || {});
  return cfg;
}

/**
 * 回放主流程
 * @returns {{days:Array, trades:Array, pooled:object, coverage:object, gate:object}}
 */
function replay(opts = {}) {
  const env = opts.env || B.getEnv();
  const cfg = mergeCfg(opts.cfg);
  const from = opts.from || cfg.dates.from;
  const to = opts.to || cfg.dates.to;

  const panelDates = env.blockPanel.dates;
  const srcAll = env.stockPanel.dates || [];
  const srcDates = srcAll.filter((d) => (!from || d >= from) && (!to || d <= to));

  const days = [];
  const trades = [];
  const coverage = {
    srcDatesInPanel: srcDates.length,
    srcTotal: srcAll.length,
    attempted: 0,
    planned: 0,
    skipped: {},
    pairsWithVerification: 0,
  };

  for (const src of srcDates) {
    coverage.attempted++;
    let plan;
    try {
      plan = B.buildPlan(src, cfg, env);
    } catch (e) {
      const k = 'error:' + e.message;
      coverage.skipped[k] = (coverage.skipped[k] || 0) + 1;
      continue;
    }
    if (!plan.picks.length) {
      coverage.skipped['no-picks'] = (coverage.skipped['no-picks'] || 0) + 1;
      days.push({ sourceDate: src, planDate: plan.planDate, nPicks: 0, blocks: plan.blocks.length, cands: plan.meta.blocksCandidates });
      continue;
    }
    coverage.planned++;
    const ver = V.verifyPlan(plan, plan.planDate, env, cfg);
    if (ver.summary.counts.nodata < ver.picks.length) coverage.pairsWithVerification++;

    const byStatus = { ok: [], weak: [], invalid: [], nodata: [] };
    for (const r of ver.picks) {
      byStatus[r.status].push(r);
      if (Number.isFinite(r.ret1)) {
        trades.push({
          code: r.code, name: r.name, block: r.block, planType: r.planType,
          date: plan.planDate, sourceDate: src,
          status: r.status, tradeable: r.tradeable === true,
          ret: r.ret1, ret3: r.ret3, ret5: r.ret5,
          hold: 1, year: plan.planDate.slice(0, 4),
        });
      }
    }
    const dayRet = (arr) => {
      const v = arr.map((x) => x.ret1).filter(Number.isFinite);
      return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
    };
    days.push({
      sourceDate: src, planDate: plan.planDate,
      nPicks: ver.picks.length, blocks: plan.blocks.length,
      cands: plan.meta.blocksCandidates,
      counts: ver.summary.counts,
      ret1: dayRet(ver.picks),
      ret1Ok: dayRet(byStatus.ok),
      ret1Weak: dayRet(byStatus.weak),
      ret1Invalid: dayRet(byStatus.invalid),
      dq: ver.summary.dataQuality,
    });
  }

  /* --------- 汇总 --------- */
  const tradable = trades.filter((t) => t.tradeable);
  const withRet = tradable.filter((t) => Number.isFinite(t.ret));
  const dailyMeans = metrics.byDay(withRet).map((d) => d.ret);
  const dailyOk = metrics.byDay(withRet.filter((t) => t.status === 'ok')).map((d) => d.ret);
  const dailyInvalid = metrics.byDay(withRet.filter((t) => t.status === 'invalid')).map((d) => d.ret);

  const pooled = {
    daysPlanned: coverage.planned,
    picksAll: trades.length,
    picksTradable: tradable.length,
    picksWithReturn: withRet.length,
    all: metrics.summarize(withRet, 'plan/all'),
    ok: metrics.summarize(withRet.filter((t) => t.status === 'ok'), 'plan/ok'),
    weak: metrics.summarize(withRet.filter((t) => t.status === 'weak'), 'plan/weak'),
    invalid: metrics.summarize(withRet.filter((t) => t.status === 'invalid'), 'plan/invalid'),
    byYear: metrics.byYear(withRet),
    byPlanType: metrics.byField(withRet, (t) => t.planType, 'planType'),
    byStatus: metrics.byField(withRet, (t) => t.status, 'status'),
    /* 分档 × 持有期：分档在当日（09:35→收盘）与 3/5 日上的方向可能相反，
       两者必须并列展示，否则"走强就买"的隐含假设会被藏起来。 */
    byStatusHorizon: ['ok', 'weak', 'invalid'].map((s) => Object.assign(
      { status: s }, horizonStats(withRet.filter((t) => t.status === s)),
    )).concat([Object.assign({ status: 'ALL' }, horizonStats(withRet))]),
    clusterT: {
      all: +((stats.clusterT(dailyMeans).t) || 0).toFixed(2),
      ok: dailyOk.length > 1 ? +((stats.clusterT(dailyOk).t) || 0).toFixed(2) : null,
      invalid: dailyInvalid.length > 1 ? +((stats.clusterT(dailyInvalid).t) || 0).toFixed(2) : null,
      nDaysAll: dailyMeans.length,
      nDaysOk: dailyOk.length,
      nDaysInvalid: dailyInvalid.length,
    },
    /* 分档区分度：ok 档与 invalid 档的日均收益差（按日配对，避免同日多标的高估独立性） */
    tierSpread: tierSpread(days),
  };

  if (!QUICK) {
    pooled.bootstrap = {
      all: boot(dailyMeans, 0),
      ok: dailyOk.length > 2 ? boot(dailyOk, 1) : null,
    };
  }

  /* --------- 四案例闸门 --------- */
  const gate = casesGate(env, cfg);

  return { days, trades, pooled, coverage, gate };
}

/** 单个分组在 1/3/5 日三个持有期上的均值与胜率 */
function horizonStats(arr) {
  const pick = (k) => arr.map((t) => t[k]).filter((v) => Number.isFinite(v));
  const mean = (v) => (v.length ? +(v.reduce((a, b) => a + b, 0) / v.length).toFixed(3) : null);
  const win = (v) => (v.length ? +((v.filter((x) => x > 0).length / v.length) * 100).toFixed(1) : null);
  const r1 = pick('ret'), r3 = pick('ret3'), r5 = pick('ret5');
  return { n: r1.length, ret1: mean(r1), win1: win(r1), ret3: mean(r3), win3: win(r3), ret5: mean(r5), win5: win(r5) };
}

function boot(arr, seedOffset) {
  if (!arr.length) return null;
  const ci = stats.bootstrapMeanCI(arr, { iters: 5000, seed: 20261008 + seedOffset });
  const pv = stats.bootstrapPValue(arr, { iters: 5000, seed: 20261008 + seedOffset });
  return {
    n: arr.length, mean: +stats.mean(arr).toFixed(3),
    ci: [+ci.lo.toFixed(3), +ci.hi.toFixed(3)], p: +pv.p.toFixed(4), blockLen: ci.blockLen,
  };
}

/** 按交易日汇总三档，计算 ok 与 invalid 的日均差 */
function tierSpread(days) {
  const oks = [], invs = [], both = [];
  for (const d of days) {
    /* 注意：nPicks=0 的日期没有 ret1Ok/ret1Invalid 字段（undefined），
       必须用 Number.isFinite 判定，否则会把 undefined 推进数组导致均值为 NaN */
    const ok = Number.isFinite(d.ret1Ok) ? d.ret1Ok : null;
    const iv = Number.isFinite(d.ret1Invalid) ? d.ret1Invalid : null;
    if (ok === null && iv === null) continue;
    if (ok !== null) oks.push(ok);
    if (iv !== null) invs.push(iv);
    if (ok !== null && iv !== null) both.push(ok - iv);
  }
  return {
    okDays: oks.length, invalidDays: invs.length, pairedDays: both.length,
    okMean: oks.length ? +stats.mean(oks).toFixed(3) : null,
    invalidMean: invs.length ? +stats.mean(invs).toFixed(3) : null,
    pairedMeanDiff: both.length ? +stats.mean(both).toFixed(3) : null,
    pairedT: both.length > 1 ? +((stats.clusterT(both).t) || 0).toFixed(2) : null,
  };
}

/** 四案例闸门：在各自计划夜生成计划，检查 picks 是否包含目标代码 */
function casesGate(env, cfg) {
  const rows = [];
  let pass = 0;
  for (const c of CASES) {
    const plan = B.buildPlan(c.sourceDate, cfg, env);
    const pick = plan.picks.find((p) => p.code === c.code);
    const ok = !!pick;
    if (ok) pass++;
    rows.push({
      name: c.name, code: c.code,
      sourceDate: c.sourceDate, planDate: c.planDate,
      hit: ok,
      planDateActual: plan.planDate,
      planDateMatch: plan.planDate === c.planDate,
      rankInBlock: pick ? pick.rankInBlock : null,
      planType: pick ? pick.planType : null,
      expectedRankInBlock: c.rankInBlock,
      sensitive: c.sensitive,
      planPicks: plan.picks.length,
      planBlocks: plan.blocks.length,
    });
  }
  return { total: CASES.length, pass, rows };
}

function main() {
  const from = argVal('--from'), to = argVal('--to');
  console.log('=== 盘前计划回放 ===');
  const t0 = Date.now();
  const res = replay({ from, to, quick: QUICK });
  const p = res.pooled, c = res.coverage, g = res.gate;

  console.log(`\n[四案例闸门] ${g.pass}/${g.total} ${g.pass === g.total ? '通过' : '失败'}`);
  for (const r of g.rows) {
    console.log(`  ${r.hit ? 'HIT ' : 'MISS'} ${r.name.padEnd(5)} 计划夜 ${r.sourceDate} → ${r.planDateActual}` +
      `  板块内排名 ${r.rankInBlock}/${r.expectedRankInBlock}  ${r.planType || '-'}  计划标的 ${r.planPicks}`);
    if (r.sensitive) console.log(`        ⚠ ${r.sensitive}`);
  }

  console.log(`\n[覆盖] 个股面板计划夜 ${c.srcTotal} 个，本区间 ${c.srcDatesInPanel} 个，产出计划 ${c.planned} 个`);
  console.log(`        跳过：${JSON.stringify(c.skipped)}`);
  console.log(`\n[标的] 全部 ${p.picksAll}，可成交 ${p.picksTradable}，有收益 ${p.picksWithReturn}`);

  const row = (x) => `${String(x.label).padEnd(12)} n=${String(x.n).padStart(4)} 胜率 ${String(x.winRate).padStart(5)}% 均 ${String(x.avg).padStart(7)}% 中位 ${String(x.median).padStart(7)}% 回撤 ${String(x.maxDD).padStart(6)}%`;
  console.log('\n' + row(p.all));
  console.log(row(p.ok));
  console.log(row(p.weak));
  console.log(row(p.invalid));

  console.log('\n[分档区分度] ' + JSON.stringify(p.tierSpread));
  console.log('[按日聚类 t] ' + JSON.stringify(p.clusterT));
  if (p.bootstrap) console.log('[自助法] ' + JSON.stringify(p.bootstrap));
  console.log('\n[按年]');
  for (const y of p.byYear) console.log('  ' + row(y));
  console.log('[按计划类型]');
  for (const y of p.byPlanType) console.log('  ' + row(y));

  const R = require('./report');
  const paths = R.writeReport({ ...res, generatedAt: new Date().toISOString(), quick: QUICK, cfg: PLAN_CFG, elapsedMs: Date.now() - t0 });
  console.log('\n报告已写入', paths.jsonPath);
  console.log('         ', paths.mdPath);

  if (GATE && g.pass !== g.total) {
    console.error(`\n✗ 四案例闸门失败（${g.pass}/${g.total}），退出码 1`);
    process.exit(1);
  }
  console.log('\n✓ 完成，用时 ' + ((Date.now() - t0) / 1000).toFixed(1) + 's');
}

if (require.main === module) main();
module.exports = { replay, casesGate, mergeCfg, tierSpread };
