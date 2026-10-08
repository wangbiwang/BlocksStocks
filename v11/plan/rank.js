/**
 * V11 盘前计划层 —— 打分与排序
 *
 * 排序键按已批准的顺序（字典序，前一项优先），只影响截断与展示，不参与是否入选：
 *   1. rankInBlock 升序          指定板块内昨日涨幅排名，越小越强
 *   2. rankPct 档分 降序         昨日全市场涨幅排名分位（≤1% / ≤2% / ≤5% / 其余）
 *   3. pd1ChgNorm 降序           归一主板基准后的昨日涨幅
 *   4. dde 降序                  昨日大单净额
 *   5. heat 升序                 昨日热度排名（缺失视为最末）
 *   6. mv 档分 降序              流通市值分档
 *
 * 为什么不用「阈值 + 硬门槛」排序：全市场排名分位在昨日涨幅≥7% 的 902 个观测里
 * p50 = 1.69%、≤1% 仅覆盖 31.2% —— 硬切会砍掉 69% 的候选，且四案例恰好贴在
 * 0.81%~0.88% 这条线上。改用打分后，截断由「每板块只数上限」完成，四案例仍在最高档。
 */
'use strict';

function tierScore(tiers, value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return 0;
  for (const t of tiers) if (value <= t.max) return t.score;
  return 0;
}

function rankPctScore(f, cfg) {
  if (f.rank === null || f.rankBase === null || !f.rankBase) return 0;
  return tierScore(cfg.rankPctTiers, f.rank / f.rankBase);
}

function mvScore(f, cfg) {
  return tierScore(cfg.mvTiers, f.mv);
}

/** 计划类型：突破（首板）/ 跟随（强势未涨停）/ 低吸 */
function planTypeOf(f, cfg) {
  if (f.pd1LimitUp && !f.pd2LimitUp) return '突破';
  if (!f.pd1LimitUp && f.pd1ChgNorm >= cfg.pd1ChgMin) return '跟随';
  return '低吸';
}

/** 放弃条件（与 grade 口径保持一致） */
function invalidIfOf(cfg) {
  return `09:35 涨幅 < 0 或 09:35 未站上当日开盘价（允许的最小分歧 ${cfg.grade.deltaMin}）`;
}

/**
 * 组装一条计划标的（打分是纯函数，便于测试）
 * @param {object} f      stockFields 结果
 * @param {object} cfg    PLAN_CFG
 * @param {number} rankInBlock 板块内昨日涨幅排名（从 1 开始）
 */
function makePick(f, cfg, rankInBlock) {
  const scores = {
    rankPct: rankPctScore(f, cfg),
    mv: mvScore(f, cfg),
  };
  return {
    code: f.code,
    name: f.name,
    pd1Chg: round(f.pd1Chg, 3),
    pd1ChgNorm: round(f.pd1ChgNorm, 3),
    rankInBlock,
    rank: f.rank,
    rankBase: f.rankBase,
    rankPct: f.rank && f.rankBase ? round(f.rank / f.rankBase, 5) : null,
    dde: f.dde === null ? null : Math.round(f.dde),
    flow: f.flow === null ? null : Math.round(f.flow),
    heat: f.heat,
    mv: f.mv === null ? null : Math.round(f.mv),
    vol: f.vol,
    close: f.close,
    pd1LimitUp: f.pd1LimitUp,
    pd2Chg: round(f.pd2Chg, 3),
    planType: planTypeOf(f, cfg),
    invalidIf: invalidIfOf(cfg),
    scores,
    score: scores.rankPct + scores.mv,
  };
}

/** 字典序比较：符合则返回负数（a 排前） */
function comparePicks(a, b) {
  if (a.rankInBlock !== b.rankInBlock) return a.rankInBlock - b.rankInBlock;
  if (a.scores.rankPct !== b.scores.rankPct) return b.scores.rankPct - a.scores.rankPct;
  const ca = Number.isFinite(a.pd1ChgNorm) ? a.pd1ChgNorm : -Infinity;
  const cb = Number.isFinite(b.pd1ChgNorm) ? b.pd1ChgNorm : -Infinity;
  if (ca !== cb) return cb - ca;
  const da = a.dde === null ? -Infinity : a.dde;
  const db = b.dde === null ? -Infinity : b.dde;
  if (da !== db) return db - da;
  const ha = a.heat === null ? Infinity : a.heat;
  const hb = b.heat === null ? Infinity : b.heat;
  if (ha !== hb) return ha - hb;
  return b.scores.mv - a.scores.mv;
}

/**
 * 板块排序：按「该板块内最好的一只标的」的字典序位置
 * —— 目的是让「含有强票的板块」优先进入计划，而不是让「板块自身涨幅大」的优先。
 */
function compareBlocksByBestPick(a, b) {
  if (!a.picks.length) return b.picks.length ? 1 : 0;
  if (!b.picks.length) return -1;
  return comparePicks(a.picks[0], b.picks[0]);
}

function round(x, n = 2) {
  const v = Number(x);
  return Number.isFinite(v) ? +v.toFixed(n) : null;
}

module.exports = {
  tierScore, rankPctScore, mvScore, planTypeOf, invalidIfOf,
  makePick, comparePicks, compareBlocksByBestPick, round,
};
