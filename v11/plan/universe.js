/**
 * V11 盘前计划层 —— 候选池
 *
 * 两个纯 pd1 的口径，全部只用「≤ sourceDate」的日线字段：
 *
 * 1) 板块层：v9 预筛页的候选口径（strategy-preselect.js:49-69 的等价实现）
 *      isYesterday   = trend12 && trend3 && trend4 && trendStage && fund1 && change1
 *                      && volBreak && hasLeader && rankOrChg
 *      isSuperHotBase = pd1Flow>0 && pd1Net>0 && pd1Chg>0 && M05>M10 && M05>prevM05
 *      candidate     = isYesterday || isSuperHotBase
 *    ⚠ 不能用 evaluateBlockStrong（V8）或 evaluateBlockStrongV9：两者都含
 *      td 09:35 字段（change2 / flowOk / superHot / mainLine / 09:35 资金），计划夜不存在。
 *    ⚠ 本模块读 block-panel.json 的原始 series，不经 blockCtx —— 因为后者未载入
 *      ma10 / ma60 / dif / dea / macd。同时不改动 v11/strategy/block.js。
 *
 * 2) 个股层：只取 sourceDate / pd2 两个纯日期槽位的字段。
 */
'use strict';

const NF = require('./nofuture');

function stripPrefix(code) { return String(code || '').replace(/^(sh|sz|bj)/i, ''); }
function isMainBoard(code) { return /^(60|00)/.test(stripPrefix(code)); }
function num(x) { const n = Number(x); return Number.isFinite(n) ? n : null; }

/* ---------------------------------------------------------------- 板块层 */

/** 取板块在 pd1 / pd2 两个纯日期槽位上的字段（分时槽位一律不取） */
function blockFields(panel, code, pd1, pd2) {
  const b = panel.blocks[code];
  if (!b) return null;
  const s = b.series || {};
  const a = NF.fieldAt(s, pd1, pd1);
  const p = NF.fieldAt(s, pd2, pd1);
  if (!a) return null;
  const g = (o, k) => (o && Number.isFinite(Number(o[k])) ? Number(o[k]) : null);
  return {
    code, name: b.name, type: b.type,
    M01: g(a, 'ma1'), M05: g(a, 'ma5'), M10: g(a, 'ma10'), M21: g(a, 'ma21'), M60: g(a, 'ma60'),
    prevM05: g(p, 'ma5'), prevM10: g(p, 'ma10'), prevM21: g(p, 'ma21'), prevM60: g(p, 'ma60'),
    macdDiff: g(a, 'dif'), macdDea: g(a, 'dea'), macdMacd: g(a, 'macd'),
    prevMacdDiff: g(p, 'dif'), prevMacdDea: g(p, 'dea'), prevMacdMacd: g(p, 'macd'),
    volPd1: g(a, 'vol'), volPd2: g(p, 'vol'),
    limitUpCount: g(a, 'zt') || 0,
    pd1Chg: g(a, 'chg'), pd1Flow: g(a, 'flow'), pd1Net: g(a, 'dde'),
    rankPd1: g(a, 'rank'), rankBasePd1: g(a, 'rankBase'),
  };
}

/**
 * 板块候选判定（纯 pd1）
 * @returns {{pass:boolean, isYesterday:boolean, isSuperHotBase:boolean, conditions:object, f:object}}
 */
function evaluateBlockPreselect(panel, code, pd1, pd2, cfg) {
  /* v8strong 含 td 09:35 字段（change2 / flowOk / superHot），计划夜不存在 → 先于取数拒绝 */
  if (!cfg || cfg.blockCriteria !== 'preselect') {
    throw new Error(`[plan] blockCriteria=${cfg && cfg.blockCriteria} 含 td 字段，不可用于盘前计划`);
  }
  const f = blockFields(panel, code, pd1, pd2);
  if (!f) return { pass: false, isYesterday: false, isSuperHotBase: false, conditions: null, f: null };

  const has = (...ks) => ks.every((k) => f[k] !== null && f[k] !== undefined);

  const trend12 = has('M01', 'M05', 'M10', 'M21', 'M60', 'prevM05')
    && f.M01 > f.M05 && f.M01 > f.M10 && f.M01 > f.M21 && f.M01 > f.M60 && f.M05 > f.prevM05;
  const trend3 = has('macdDiff', 'macdDea') && has('macdMacd', 'prevMacdMacd')
    && (f.macdDiff > f.macdDea || f.macdMacd > f.prevMacdMacd);
  const trend4 = has('macdMacd', 'prevMacdMacd', 'macdDiff', 'prevMacdDiff')
    && f.macdMacd > f.prevMacdMacd && f.macdDiff > f.prevMacdDiff;
  const trendStage = f.M60 !== null && f.M10 && f.M60
    ? (f.M60 > 0 && !(f.M01 / f.M10 > 1.055 && f.M01 / f.M60 > 1.15))
    : false;
  const fund1 = f.pd1Net !== null && f.pd1Net > 0;
  const change1 = f.pd1Chg !== null && f.pd1Chg > 0;
  const volBreak = f.volPd1 !== null && f.volPd2 !== null && f.volPd1 > f.volPd2;
  const hasLeader = f.limitUpCount > 0;

  const rankTop20 = f.rankPd1 !== null && f.rankPd1 <= 20;
  const pd1ChgGt2 = f.pd1Chg !== null && f.pd1Chg > 2;
  let rankPctOk = false;
  if (cfg.blockRankOrChgPctMax != null && f.rankPd1 !== null && f.rankBasePd1) {
    rankPctOk = (f.rankPd1 / f.rankBasePd1) <= cfg.blockRankOrChgPctMax;
  }
  const rankOrChg = rankTop20 || pd1ChgGt2 || rankPctOk;

  const isYesterday = trend12 && trend3 && trend4 && trendStage && fund1 && change1
    && volBreak && hasLeader && rankOrChg;

  const superHotBase = f.pd1Flow !== null && f.pd1Net !== null && f.pd1Chg !== null
    && f.pd1Flow > 0 && f.pd1Net > 0 && f.pd1Chg > 0
    && f.M05 !== null && f.M10 !== null && f.prevM05 !== null
    && f.M05 > f.M10 && f.M05 > f.prevM05;

  const pass = isYesterday || superHotBase;

  return {
    pass, isYesterday, isSuperHotBase: superHotBase,
    conditions: {
      trend12, trend3, trend4, trendStage, fund1, change1, volBreak, hasLeader,
      rankTop20, pd1ChgGt2, rankPctOk, rankOrChg, superHotBase,
    },
    f,
  };
}

/** 枚举全部板块，返回候选（pass = true） */
function listBlockCandidates(panel, pd1, pd2, cfg) {
  const out = [];
  for (const code of Object.keys(panel.blocks)) {
    const r = evaluateBlockPreselect(panel, code, pd1, pd2, cfg);
    if (!r.pass) continue;
    const f = r.f;
    out.push({
      code, name: f.name, type: f.type,
      chg: f.pd1Chg, zt: f.limitUpCount, dde: f.pd1Net, flow: f.pd1Flow,
      rank: f.rankPd1, rankBase: f.rankBasePd1,
      rankPct: f.rankPd1 && f.rankBasePd1 ? f.rankPd1 / f.rankBasePd1 : null,
      viaSuperHot: !r.isYesterday && r.isSuperHotBase,
      conditions: r.conditions,
    });
  }
  return out;
}

/* ---------------------------------------------------------------- 个股层 */

/** 取个股在 pd1 / pd2 两个纯日期槽位上的特征（分时槽位一律不取） */
function stockFields(stockPanel, code, pd1, pd2) {
  const s = stockPanel.codes[code];
  if (!s) return null;
  const a = NF.fieldAt(s.series, pd1, pd1);
  if (!a || !Number.isFinite(Number(a.chg))) return null;
  const p = NF.fieldAt(s.series, pd2, pd1);
  const g = (o, k) => (o && Number.isFinite(Number(o[k])) ? Number(o[k]) : null);
  const main = isMainBoard(code);
  const limit = main ? 9.5 : 19.5;
  const chg = Number(a.chg);
  const pd2Chg = g(p, 'chg');
  return {
    code, name: s.name || '', main, limit,
    pd1Chg: chg,
    pd1ChgNorm: main ? chg : chg / 2,
    pd1LimitUp: chg >= limit,
    pd2Chg, pd2Known: pd2Chg !== null,
    pd2LimitUp: pd2Chg !== null && pd2Chg >= limit,
    dde: g(a, 'dde'), flow: g(a, 'flow'),
    /* 0 视为缺失：面板对缺失字段写入 null，但历史解析路径里可能出现 0；
       若把 0 当有效市值，会使其被误判为「<50 亿小盘」通过上限检查。 */
    heat: (function () { const v = g(a, 'heat'); return v && v > 0 ? v : null; })(),
    mv: (function () { const v = g(a, 'mv'); return v && v > 0 ? v : null; })(),
    vol: g(a, 'vol'), close: g(a, 'close'),
    rank: g(a, 'rank'), rankBase: g(a, 'rankBase'),
  };
}

/**
 * 个股硬门槛（全 AND，只用 ≤ pd1 数据）
 * @returns {{pass:boolean, checks:object, warnings:string[]}}
 */
function evaluateStockPlan(f, cfg) {
  const w = [];
  const ch = {};
  ch.pd1Chg = f.pd1ChgNorm >= cfg.pd1ChgMin;
  ch.dde = !cfg.requireDdePositive ? true : (f.dde !== null && f.dde > 0);
  /* ⚠ null 表示「不设上限」，不可写成 f.x <= cfg.xMax —— 那样 null 会被当成 0，
     把所有有数据的候选全部拒掉（该 bug 由 test/plan-sensitivity.js 的 mvMax/heatMax=null 变体暴露）。 */
  ch.heat = (cfg.heatMax == null || f.heat === null) ? true : (f.heat <= cfg.heatMax);
  if (f.heat === null) w.push('heat-missing');
  ch.mvMax = (cfg.mvMax == null || f.mv === null) ? true : (f.mv <= cfg.mvMax);
  if (f.mv === null) w.push('mv-missing');
  ch.mvMin = cfg.mvMin == null ? true : (f.mv !== null && f.mv >= cfg.mvMin);
  /* 首发强：昨日涨停时，前一日不得也涨停。
     pd2 缺失时按 V9 既有语义降级为「通过」，并记 warning（缺失不判负）。 */
  if (!cfg.requireFresh) ch.fresh = true;
  else if (!f.pd2Known) { ch.fresh = true; w.push('pd2-missing'); }
  else ch.fresh = !(f.pd1LimitUp && f.pd2LimitUp);
  /* 明确禁用的条件：即使配置被打开，这里也强制为 true，并在 cases 测试中断言其未被启用 */
  ch.__forbiddenOk = !cfg.forbidden.requireFlowPositive && !cfg.forbidden.requireMaAlignment
    && cfg.forbidden.amtMin == null;

  const pass = Object.values(ch).every(Boolean);
  return { pass, checks: ch, warnings: w };
}

module.exports = {
  stripPrefix, isMainBoard, blockFields, evaluateBlockPreselect,
  listBlockCandidates, stockFields, evaluateStockPlan,
};
