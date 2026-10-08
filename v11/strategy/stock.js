/**
 * V11 个股层策略
 *
 * 保留 V9 的核心骨架（主线板块 + 昨日强 + 今日 09:35 延续 + 板块内领涨 + 不跳水），
 * 但按 2026-09-15 调研做了三处修订：
 *   1. 增加「09:35 价格必须站上当日开盘价」——多个独立来源共同强调开盘价是多空分界。
 *      实现上不需要额外数据：站上开盘价 ⟺ 09:35 涨幅 > 开盘跳空幅度。
 *   2. 增加「官方全市场排名分位」约束（问财返回的 名次/基数），口径比"板块内排名"干净。
 *   3. 明确区分「可成交 / 09:35 已封板」—— 封板样本不计入可执行绩效。
 */
'use strict';

function isMainBoard(code) { return /^(sh|sz)?(60|00)/.test(code) || /^(60|00)/.test(String(code).replace(/^(sh|sz|bj)/, '')); }

/**
 * 组装单只个股在某个交易日的特征
 * @param {object} sp     stock-panel
 * @param {object} kl     kline-cache
 * @param {Map}    klIdx  code -> Map(dateIdx -> pos)
 * @param {Map}    klDateIdx date -> idx
 * @param {string} code
 * @param {string} D      信号日
 * @param {string} pd1    前一交易日
 * @param {string} pd2
 */
function stockFeatures(sp, code, D, pd1, pd2) {
  const s = sp.codes[code];
  if (!s) return null;
  const ser = s.series;
  const d35 = ser[`${D} 09:35`], d33 = ser[`${D} 09:33`];
  const r35 = ser[`${D} 09:35`] || {}, rd = ser[D] || {};
  if (!d35 || d35.chg == null) return null;
  const raw = s.code.replace(/^(sh|sz|bj)/, '');
  const main = /^(60|00)/.test(raw);
  const limit = main ? 9.5 : 19.5;
  return {
    code, name: s.name, main, limit,
    chg0935: d35.chg,
    chg0933: d33 && d33.chg != null ? d33.chg : NaN,
    flow0935: d35.flow != null ? d35.flow : NaN,
    dde0935: d35.dde != null ? d35.dde : NaN,
    pd1Chg: ser[pd1] && ser[pd1].chg != null ? ser[pd1].chg : NaN,
    pd1Dde: ser[pd1] && ser[pd1].dde != null ? ser[pd1].dde : NaN,
    pd1Heat: ser[pd1] && ser[pd1].heat != null ? ser[pd1].heat : NaN,
    pd2Chg: ser[pd2] && ser[pd2].chg != null ? ser[pd2].chg : NaN,
    mv: ser[pd1] && ser[pd1].mv != null ? ser[pd1].mv : NaN,
    rank: r35.rank != null ? r35.rank : (rd.rank != null ? rd.rank : null),
    rankBase: r35.rankBase != null ? r35.rankBase : (rd.rankBase != null ? rd.rankBase : null),
    isLimit0935: d35.chg >= limit,
  };
}

/**
 * 个股层判定
 * @param {object} f       stockFeatures 结果
 * @param {object} cfg     config.stock
 * @param {object} ctx     环境：{ blockOk, rankInBlock, openGapPct, nStrongBlocks }
 */
function evaluateStockV11(f, cfg, ctx) {
  const ch = {};
  const pd1Norm = f.main ? f.pd1Chg : f.pd1Chg / 2;   // 创业板/科创板折算到 10% 基准
  const delta = f.chg0935 - f.chg0933;

  ch.blockStrong = !!ctx.blockOk;
  ch.pd1Chg = Number.isFinite(pd1Norm) && pd1Norm >= cfg.pd1ChgMin;
  ch.chg0935 = Number.isFinite(f.chg0935) && f.chg0935 >= cfg.chg0935Min;
  ch.tradeable = f.chg0935 < f.limit - (cfg.limitBuffer || 0);   // 未封板才买得进
  ch.deltaOk = !Number.isFinite(delta) ? true : delta >= cfg.deltaMin;
  ch.rankInBlock = cfg.rank0935Max == null ? true
    : (Number.isFinite(ctx.rankInBlock) ? ctx.rankInBlock <= cfg.rank0935Max : false);
  ch.rankPct = cfg.rankPctMax == null ? true
    : (f.rank != null && f.rankBase != null ? (f.rank / f.rankBase) <= cfg.rankPctMax : false);
  /* 站上开盘价：09:35 涨幅 > 开盘跳空幅度 */
  ch.aboveOpen = !cfg.requireAboveOpen ? true
    : (Number.isFinite(ctx.openGapPct) ? f.chg0935 > ctx.openGapPct : true);
  /* 热度护栏：昨日涨停者豁免 */
  const pd1LimitUp = Number.isFinite(f.pd1Chg) && f.pd1Chg >= f.limit;
  ch.heatOk = pd1LimitUp || !Number.isFinite(f.pd1Heat) ? true
    : (f.pd1Heat >= cfg.heatMin && f.pd1Heat <= cfg.heatMax);
  /* 新鲜度：昨日涨停则前一日不能也涨停 */
  const pd2LimitUp = Number.isFinite(f.pd2Chg) && f.pd2Chg >= f.limit;
  ch.freshOk = !cfg.requireFirstLimitUp ? true : !(pd1LimitUp && pd2LimitUp);
  ch.flowOk = !cfg.flowMustPositive ? true
    : (Number.isFinite(f.pd1Dde) && f.pd1Dde > 0 && Number.isFinite(f.dde0935) && f.dde0935 > 0);

  const hit = Object.values(ch).every(Boolean);

  /* 质量分（排序用） */
  let score = 0;
  if (Number.isFinite(ctx.rankInBlock)) score += Math.max(0, 6 - ctx.rankInBlock) * 8;
  if (Number.isFinite(delta) && delta >= 0) score += 6; else if (delta >= -3) score += 4;
  score += Math.min(Math.max(f.chg0935, 0), 10) * 0.8;
  if (pd1LimitUp) score += 6;
  if (Number.isFinite(f.pd1Dde) && f.pd1Dde > 0) score += 3;

  return { hit, checks: ch, score: Math.round(score * 10) / 10, pd1LimitUp };
}

module.exports = { stockFeatures, evaluateStockV11, isMainBoard };
