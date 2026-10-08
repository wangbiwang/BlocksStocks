/**
 * V11 盘前计划层 —— 次日验证
 *
 * 在 planDate（信号日）当天，把计划里的每一只标的与当日实际表现对照，给出三档结论。
 *
 * 关键约定：
 *   1. **未触发、已封板、无数据的标的必须保留在输出里**（status 含 nodata）。
 *      这是本层存在的意义 —— 旧链路里「计划里但今天没命中」的票会直接从页面上消失，
 *      导致无法对照计划。此处在结构上杜绝该问题。
 *   2. 入场价沿用 V11 既有口径：`前收 × (1 + 09:35涨幅)`，前收取自腾讯日线。
 *      该口径在 v11 自检里有一条断言把守（7601 条 09:35 记录全部落在涨跌停区间内）。
 *   3. 分档只用于「计划是否被验证」，不构成买卖指令：
 *        invalid（失效）：09:35 涨幅 < 0
 *        ok     （符合）：09:35 涨幅 ≥ okChg0935Min 且 站上当日开盘价 且 未走弱
 *        weak   （走弱）：其余
 *        站上开盘价 ⟺ chg0935 > 开盘跳空幅度（与 v11/strategy/stock.js:73-75 同口径）
 */
'use strict';

const config = require('../config');
const RU = require('../strategy/rules');
const { PLAN_CFG } = require('./config');
const U = require('./universe');

/* 个股级 kline 索引（惰性构建） */
function klineIndex(kline) {
  const idxOf = new Map(kline.dates.map((d, i) => [d, i]));
  return {
    idxOf,
    bars: kline.bars,
    /** 在升序 bars 里二分定位 idx，返回下标，找不到返回 -1 */
    pos(code, idx) {
      const bars = kline.bars[code];
      if (!bars || idx === undefined || idx === null || idx < 0) return { bars: null, p: -1 };
      let lo = 0, hi = bars.length - 1;
      while (lo <= hi) {
        const m = (lo + hi) >> 1, v = bars[m][0];
        if (v === idx) return { bars, p: m };
        if (v < idx) lo = m + 1; else hi = m - 1;
      }
      return { bars, p: -1 };
    },
  };
}

/**
 * 分档
 * @returns {{status:'ok'|'weak'|'invalid'|'nodata', why:string}}
 */
function gradeStatus(tdFeat, cfg) {
  if (!tdFeat || !Number.isFinite(tdFeat.chg0935)) return { status: 'nodata', why: 'no-0935' };
  const g = cfg.grade;
  const c35 = tdFeat.chg0935;
  if (c35 < 0) return { status: 'invalid', why: 'chg0935<0' };
  const aboveOpen = tdFeat.aboveOpen;      // true / false / null（缺 K 线 → 未知）
  const deltaOk = !Number.isFinite(tdFeat.delta) || tdFeat.delta >= g.weakDeltaMin;
  /* 缺失不判负：aboveOpen === null 时该子条件不参与判定，只在 why 里标注 */
  const openOk = aboveOpen !== false;
  if (c35 >= g.okChg0935Min && openOk && deltaOk) {
    const why = ['above-open+chg+delta'];
    if (aboveOpen === null) why.push('open-unknown');
    return { status: 'ok', why: why.join('+') };
  }
  const why = [];
  if (c35 < g.okChg0935Min) why.push('chg0935<min');
  if (aboveOpen === false) why.push('below-open');
  if (!deltaOk) why.push('delta<min');
  return { status: 'weak', why: why.join('+') || 'weak' };
}

/**
 * 验证一份计划
 * @param {object} plan      buildPlan 的结果
 * @param {string} [td]      信号日，默认取 plan.planDate
 * @param {object} env       engine.load() 结果，或 { stockPanel, kline }
 * @param {object} [cfg]     PLAN_CFG
 * @returns {object} 验证结果（含全部计划标的）
 */
function verifyPlan(plan, td, env, cfg) {
  cfg = cfg || PLAN_CFG;
  const day = td || plan.planDate;
  const stockPanel = env.stockPanel;
  const kl = klineIndex(env.kline);
  const cost = config.cost;
  const kIdx = kl.idxOf.get(day);

  const out = [];
  for (const p of plan.picks) {
    const s = stockPanel.codes[p.code];
    const ser = s ? s.series : null;
    const a35 = ser ? ser[`${day} 09:35`] : null;
    const a33 = ser ? ser[`${day} 09:33`] : null;
    const chg0935 = a35 && Number.isFinite(Number(a35.chg)) ? Number(a35.chg) : NaN;
    const chg0933 = a33 && Number.isFinite(Number(a33.chg)) ? Number(a33.chg) : NaN;

    const { bars, p: pos } = kl.pos(p.code, kIdx);
    let prevClose = NaN, openGapPct = NaN, entry = NaN;
    let ret1 = NaN, ret3 = NaN, ret5 = NaN;
    if (bars && pos >= 1) {
      prevClose = bars[pos - 1][2];
      const op = bars[pos][1];
      if (prevClose > 0) {
        openGapPct = (op / prevClose - 1) * 100;
        if (Number.isFinite(chg0935)) entry = prevClose * (1 + chg0935 / 100);
      }
      const at = (n) => (pos + n - 1 < bars.length ? bars[pos + n - 1][2] : NaN);
      if (Number.isFinite(entry)) {
        const c1 = at(1), c3 = at(3), c5 = at(5);
        if (Number.isFinite(c1)) ret1 = (c1 / entry - 1) * 100;
        if (Number.isFinite(c3)) ret3 = (c3 / entry - 1) * 100;
        if (Number.isFinite(c5)) ret5 = (c5 / entry - 1) * 100;
      }
    }
    const aboveOpen = Number.isFinite(openGapPct) && Number.isFinite(chg0935)
      ? (chg0935 > openGapPct) : null;
    const delta = (Number.isFinite(chg0935) && Number.isFinite(chg0933)) ? chg0935 - chg0933 : NaN;

    const tdFeat = {
      chg0935: Number.isFinite(chg0935) ? +chg0935.toFixed(3) : null,
      chg0933: Number.isFinite(chg0933) ? +chg0933.toFixed(3) : null,
      delta: Number.isFinite(delta) ? +delta.toFixed(3) : null,
      rank: a35 && Number.isFinite(Number(a35.rank)) ? Number(a35.rank) : null,
      rankBase: a35 && Number.isFinite(Number(a35.rankBase)) ? Number(a35.rankBase) : null,
      flow: a35 && Number.isFinite(Number(a35.flow)) ? Math.round(Number(a35.flow)) : null,
      dde: a35 && Number.isFinite(Number(a35.dde)) ? Math.round(Number(a35.dde)) : null,
      openGapPct: Number.isFinite(openGapPct) ? +openGapPct.toFixed(3) : null,
      aboveOpen,
    };
    const g = gradeStatus({ chg0935, delta, aboveOpen }, cfg);
    const limit = U.isMainBoard(p.code) ? 9.5 : 19.5;
    const sealUp = Number.isFinite(chg0935) ? (chg0935 >= limit) : null;

    out.push({
      code: p.code, name: p.name, block: p.block, blockType: p.blockType,
      planType: p.planType, rankInBlock: p.rankInBlock, pd1ChgNorm: p.pd1ChgNorm,
      status: g.status, why: g.why,
      td: tdFeat,
      entry: Number.isFinite(entry) ? +entry.toFixed(3) : null,
      prevClose: Number.isFinite(prevClose) ? +prevClose.toFixed(3) : null,
      ret1: Number.isFinite(ret1) ? +ret1.toFixed(3) : null,
      ret3: Number.isFinite(ret3) ? +ret3.toFixed(3) : null,
      ret5: Number.isFinite(ret5) ? +ret5.toFixed(3) : null,
      net1: Number.isFinite(ret1) && Number.isFinite(entry)
        ? +RU.netReturn(entry, bars[pos][2], cost).toFixed(3) : null,
      /* 可成交：09:35 未封板才买得进（与 v11/strategy/stock.js:67 同口径） */
      sealedAt0935: sealUp,
      tradeable: Number.isFinite(chg0935) ? (chg0935 < limit) : null,
      dataQuality: {
        noKline: !(bars && pos >= 1),
        no0933: !Number.isFinite(chg0933),
        /* 09:33 与 09:35 的 chg 完全相同：该日 delta 信号无信息量（数据源快照重复） */
        deltaDegenerate: Number.isFinite(delta) && delta === 0,
      },
    });
  }

  const by = { ok: [], weak: [], invalid: [], nodata: [] };
  for (const r of out) by[r.status].push(r);
  /* 可成交子集：09:35 已封板的标的按涨停价「买入」是纸上成交，单独统计（V11 既有双曲线口径） */
  const tradable = out.filter((r) => r.tradeable === true);
  const mean = (arr, k) => {
    const v = arr.map((x) => x[k]).filter((x) => Number.isFinite(x));
    return v.length ? +(v.reduce((a, b) => a + b, 0) / v.length).toFixed(3) : null;
  };
  const winRate = (arr, k) => {
    const v = arr.map((x) => x[k]).filter((x) => Number.isFinite(x));
    return v.length ? +((v.filter((x) => x > 0).length / v.length) * 100).toFixed(1) : null;
  };

  return {
    planDate: plan.planDate,
    sourceDate: plan.sourceDate,
    picks: out,
    summary: {
      total: out.length,
      counts: { ok: by.ok.length, weak: by.weak.length, invalid: by.invalid.length, nodata: by.nodata.length },
      ok: { n: by.ok.length, winRate1: winRate(by.ok, 'ret1'), mean1: mean(by.ok, 'ret1'), mean3: mean(by.ok, 'ret3'), mean5: mean(by.ok, 'ret5') },
      weak: { n: by.weak.length, winRate1: winRate(by.weak, 'ret1'), mean1: mean(by.weak, 'ret1') },
      invalid: { n: by.invalid.length, winRate1: winRate(by.invalid, 'ret1'), mean1: mean(by.invalid, 'ret1') },
      all: { n: out.length, winRate1: winRate(out, 'ret1'), mean1: mean(out, 'ret1'), mean3: mean(out, 'ret3'), mean5: mean(out, 'ret5') },
      tradeable: {
        n: tradable.length,
        winRate1: winRate(tradable, 'ret1'),
        mean1: mean(tradable, 'ret1'),
        mean3: mean(tradable, 'ret3'),
        mean5: mean(tradable, 'ret5'),
      },
      dataQuality: {
        noKline: out.filter((r) => r.dataQuality.noKline).length,
        no0933: out.filter((r) => r.dataQuality.no0933).length,
        deltaDegenerate: out.filter((r) => r.dataQuality.deltaDegenerate).length,
      },
    },
  };
}

module.exports = { verifyPlan, gradeStatus, klineIndex };
