/**
 * V11 回测引擎
 *
 * 与 v9/backtest.js 的关键区别：
 *   1. 数据源换成从 v8/cache 重建的 480 板块 × 658 交易日面板（V9 只有 32 天 × 66 板块），
 *      因此可以在远大于原来的样本上评估。
 *   2. 成交价用腾讯真实日线：买入 = 前收 × (1 + 09:35涨幅)，卖出按规则取真实 open/close/high/low，
 *      **不再使用「当日开盘价代理 09:35」**（该代理已被证伪，相关系数 0.008）。
 *   3. 强制拆「可成交 / 09:35 已封板」两条曲线。
 *   4. 反未来口径：板块与个股的"昨日及以前"特征一律取 i-1 及更早。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const config = require('../config');
const BS = require('../strategy/block');
const SS = require('../strategy/stock');
const RU = require('../strategy/rules');

function jread(p) { return JSON.parse(fs.readFileSync(path.join(ROOT, p), 'utf8')); }

function barPos(bars, idx) {
  let lo = 0, hi = bars.length - 1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1, v = bars[m][0];
    if (v === idx) return m;
    if (v < idx) lo = m + 1; else hi = m - 1;
  }
  return -1;
}

function load() {
  const blockPanel = jread(config.paths.blockPanel);
  const stockPanel = jread(config.paths.stockPanel);
  const kline = jread(config.paths.kline);
  const members = jread(path.join('v11', 'data', 'block-members.json'));
  const calendar = jread(path.join('v9', 'calendar.json'));
  return { blockPanel, stockPanel, kline, members, calendar };
}

/**
 * @param {object} opts
 *   blockMode  'v9' | 'v11' | 'persistOnly' | 'all'（all = 不开板块闸，用于隔离个股层）
 *   rules      要评估的卖出规则数组
 *   startDate/endDate
 *   onePerDay  每日只取评分最高的一笔（近似「一日一股」）
 */
function run(opts = {}) {
  const D = load();
  const { blockPanel, stockPanel, kline, members } = D;
  const cfgName = opts.blockMode || config.block.mode;
  const blockCfg = cfgName === 'all' ? null : config.block.modes[cfgName];
  if (cfgName !== 'all' && !blockCfg) throw new Error('未知 blockMode: ' + cfgName);

  const ruleKeys = opts.rules || Object.keys(RU.RULES);
  const cost = config.cost;
  const ctx = BS.buildBlockContext(blockPanel);
  const dates = ctx.dates, T = ctx.T, N = ctx.N;

  const klIdxOf = new Map(kline.dates.map((d, i) => [d, i]));
  const barsOf = kline.bars;

  const trades = [];
  const stats = { datesScanned: 0, datesWithStrong: 0, candidates: 0, hits: 0, noKline: 0, seenDates: new Set() };

  for (let i = 2; i < T; i++) {
    const day = dates[i];
    if (opts.startDate && day < opts.startDate) continue;
    if (opts.endDate && day > opts.endDate) break;
    stats.datesScanned++;

    let strong, nStrong = 0;
    if (blockCfg) {
      const feats = BS.blockFeatures(ctx, i);
      const r = BS.evaluateBlocks(ctx, i, blockCfg, feats);
      strong = r.strong; nStrong = r.nStrong;
    } else {
      strong = new Map(ctx.codes.map((c, j) => [j, { j, code: c, checks: {} }]));
      nStrong = ctx.N;
    }
    if (!strong.size) continue;
    stats.datesWithStrong++;

    const md = members.byDate[day];
    if (!md) continue;
    const pd1 = dates[i - 1], pd2 = dates[i - 2];

    /* 收集候选：同一只股票可能属于多个强势板块，取板块内排名最优的那个 */
    const cand = new Map();
    for (const [j, rec] of strong) {
      const name = blockPanel.blocks[rec.code] && blockPanel.blocks[rec.code].name;
      if (!name) continue;
      const list = md[name];
      if (!list || list.length < (config.block.minMembers || 1)) continue;
      const arr = [];
      for (const c of list) {
        const f = SS.stockFeatures(stockPanel, c, day, pd1, pd2);
        if (f) arr.push({ c, f });
      }
      if (!arr.length) continue;
      arr.sort((a, b) => b.f.chg0935 - a.f.chg0935);
      for (let k = 0; k < arr.length; k++) {
        const cur = { f: arr[k].f, block: name, blockCode: rec.code, rankInBlock: k + 1, blockRec: rec };
        const prev = cand.get(arr[k].c);
        if (!prev || cur.rankInBlock < prev.rankInBlock) cand.set(arr[k].c, cur);
      }
    }
    if (!cand.size) continue;

    for (const [code, item] of cand) {
      const f = item.f;
      if (f.chg0935 < (opts.minChg0935 != null ? opts.minChg0935 : 0)) continue;
      /* 开盘跳空幅度：需要 K 线，用于「站上开盘价」条件 */
      const ki = klIdxOf.get(day), kpd1 = klIdxOf.get(pd1);
      const bars = barsOf[code];
      let openGapPct = NaN, i0 = -1;
      if (bars && bars.length && ki !== undefined && kpd1 !== undefined) {
        const p0 = barPos(bars, kpd1), p1 = barPos(bars, ki);
        if (p0 >= 0 && p1 >= 0) {
          i0 = p1;
          const prevClose = bars[p0][2], op = bars[p1][1];
          if (prevClose > 0) openGapPct = (op / prevClose - 1) * 100;
        }
      }
      stats.candidates++;
      const res = SS.evaluateStockV11(f, config.stock, {
        blockOk: true, rankInBlock: item.rankInBlock, openGapPct,
        nStrongBlocks: nStrong,
      });
      if (!res.hit) continue;
      if (i0 < 0) { stats.noKline++; continue; }
      stats.hits++;

      const prevClose = bars[barPos(bars, kpd1)][2];
      const entry = prevClose * (1 + f.chg0935 / 100);
      const rets = {};
      const holds = {};
      for (const rk of ruleKeys) {
        const sim = RU.simulate(bars, i0, rk, entry, f.limit, {
          hardStopLoss: config.rules.hardStopLoss,
          maxHold: config.rules.maxHold,
        });
        if (!sim) { rets[rk] = null; holds[rk] = null; continue; }
        rets[rk] = RU.netReturn(entry, sim.exitPrice, cost);
        holds[rk] = sim.hold;
      }
      const barD = bars[i0];
      trades.push({
        code, name: f.name, date: day, block: item.block, blockCode: item.blockCode,
        main: f.main, entry, closeD: barD[2], openD: barD[1], highD: barD[3], lowD: barD[4],
        entryChg: f.chg0935, delta: f.chg0935 - f.chg0933,
        pd1Chg: f.pd1Chg, pd1Heat: f.pd1Heat, rankInBlock: item.rankInBlock,
        rank: f.rank, rankBase: f.rankBase, openGapPct,
        tradeable: !f.isLimit0935, isLimit0935: f.isLimit0935,
        ruleRet: rets, ruleHold: holds,
        blockCum3: item.blockRec.cum3, blockCum5: item.blockRec.cum5,
        blockZtPrev: item.blockRec.ztPrev, blockRank935: item.blockRec.rank935,
        blockRps: item.blockRec.rps,
      });
      stats.seenDates.add(day);
    }
  }

  return { trades, stats, ctx, blockMode: cfgName, ruleKeys };
}

/** 把 trades 摊平成某条规则的交易列表 */
function toTrades(res, ruleKey, filterFn) {
  const out = [];
  for (const t of res.trades) {
    const r = t.ruleRet[ruleKey];
    if (r == null) continue;
    if (filterFn && !filterFn(t)) continue;
    out.push({ ret: r, date: t.date, hold: t.ruleHold[ruleKey], code: t.code, name: t.name, entryChg: t.entryChg, block: t.block });
  }
  out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return out;
}

module.exports = { run, toTrades, load, barPos };
