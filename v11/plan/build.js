/**
 * V11 盘前计划层 —— 计划生成
 *
 * 链路：sourceDate（计划夜）收盘后 → 板块候选（纯 pd1）→ 逐板块取当日成员
 *      → 个股硬门槛 → 板块内排名 → 排序截断 → 计划对象（无前视断言）→ 落盘。
 *
 * 为什么板块排序按「板块内最好的一只标的」而不是按板块自身涨幅：
 *   计划的目的资产是「个股」，一个涨幅 2% 的板块里可能已经出现涨停龙头，
 *   而涨幅 3% 的板块可能全是跟风。按自身涨幅排会把前者挤出 maxBlocks。
 *
 * 用法：
 *   const { buildPlan, writePlan, readPlan } = require('./build');
 *   const plan = buildPlan('20240102');
 */
'use strict';

const fs = require('fs');
const path = require('path');
const engine = require('../backtest/engine');
const { PLAN_CFG } = require('./config');
const NF = require('./nofuture');
const U = require('./universe');
const R = require('./rank');

const PLAN_DIR = path.join(__dirname, '..', '..', 'data', 'plan');

let _env = null;
/** 一次性装载面板；replay 传入同一 env 可避免重复构建 63MB 上下文 */
function getEnv(force) {
  if (!_env || force) _env = engine.load();
  return _env;
}
function nextDate(dates, d) {
  const i = dates.indexOf(d);
  return i >= 0 && i + 1 < dates.length ? dates[i + 1] : null;
}
function prevDate(dates, d) {
  const i = dates.indexOf(d);
  return i >= 1 ? dates[i - 1] : null;
}

/**
 * 生成一份盘前计划
 * @param {string} sourceDate 计划夜（数据截止日）YYYYMMDD
 * @param {object} [cfg]      PLAN_CFG，可局部覆盖
 * @param {object} [e]        面板环境（engine.load() 结果），传入以复用
 * @returns {object} 计划对象
 */
function buildPlan(sourceDate, cfg, e) {
  cfg = cfg || PLAN_CFG;
  const env = e || getEnv();
  const { blockPanel, stockPanel, members } = env;
  const dates = blockPanel.dates;
  if (dates.indexOf(sourceDate) < 0) throw new Error('sourceDate 不在板块面板日期内: ' + sourceDate);
  const planDate = nextDate(dates, sourceDate);
  if (!planDate) throw new Error('sourceDate 无次一交易日: ' + sourceDate);
  const pd2 = prevDate(dates, sourceDate);

  const warnings = [];
  const candBlocks = U.listBlockCandidates(blockPanel, sourceDate, pd2, cfg);
  const md = (members.byDate || {})[sourceDate] || {};

  /** @type {Array<{block:object, picks:Array, dropped:Array}>} */
  const buckets = [];
  let stocksScanned = 0, stocksMissing = 0;
  const droppedReasons = {};

  for (const b of candBlocks) {
    const list = md[b.name];
    if (!list || !list.length) { warnings.push(`block-no-members@${sourceDate}:${b.name}`); continue; }
    const feats = [];
    for (const code of list) {
      const f = U.stockFields(stockPanel, code, sourceDate, pd2);
      if (!f) { stocksMissing++; continue; }
      stocksScanned++;
      feats.push(f);
    }
    if (!feats.length) { warnings.push(`block-no-stock-data@${sourceDate}:${b.name}`); continue; }

    feats.sort((x, y) => y.pd1Chg - x.pd1Chg);
    const picks = [], dropped = [];
    for (let i = 0; i < feats.length; i++) {
      const f = feats[i];
      const rankInBlock = i + 1;
      const ev = U.evaluateStockPlan(f, cfg);
      if (!ev.pass) {
        const failed = Object.keys(ev.checks).filter((k) => k !== '__forbiddenOk' && !ev.checks[k]);
        for (const k of failed) droppedReasons[k] = (droppedReasons[k] || 0) + 1;
        dropped.push({
          code: f.code, name: f.name, pd1Chg: R.round(f.pd1Chg, 3), rankInBlock,
          reason: 'checks:' + failed.join('+'), checks: ev.checks, warnings: ev.warnings,
        });
        continue;
      }
      if (rankInBlock > cfg.rankInBlockMax) {
        droppedReasons['rankInBlock'] = (droppedReasons['rankInBlock'] || 0) + 1;
        dropped.push({
          code: f.code, name: f.name, pd1Chg: R.round(f.pd1Chg, 3), rankInBlock,
          reason: `rankInBlock>${cfg.rankInBlockMax}`,
        });
        continue;
      }
      picks.push(R.makePick(f, cfg, rankInBlock));
    }
    if (!picks.length) continue;
    picks.sort(R.comparePicks);
    buckets.push({ block: b, picks, dropped });
  }

  /* 跨板块去重：同一只票只保留「板块内排名最优」的那一次
     （与 v11/backtest/engine.js:90-107 的候选去重同口径）。
     一只票常同时属于行业与概念两个候选板块，不去重会重复计入计划标的数。 */
  const bestByCode = new Map();
  for (const bucket of buckets) {
    for (const p of bucket.picks) {
      const cur = bestByCode.get(p.code);
      if (!cur) { bestByCode.set(p.code, { bName: bucket.block.name, pick: p, others: [] }); continue; }
      if (p.rankInBlock < cur.pick.rankInBlock) {
        cur.others.push(cur.bName);
        cur.bName = bucket.block.name;
        cur.pick = p;
      } else {
        cur.others.push(bucket.block.name);
      }
    }
  }
  const dedupMap = new Map();
  for (const bucket of buckets) dedupMap.set(bucket.block.name, { block: bucket.block, picks: [], dropped: bucket.dropped });
  for (const rec of bestByCode.values()) {
    rec.pick.alsoIn = rec.others;
    dedupMap.get(rec.bName).picks.push(rec.pick);
  }
  for (const v of dedupMap.values()) v.picks.sort(R.comparePicks);
  const uniq = [...dedupMap.values()].filter((x) => x.picks.length);

  /* 板块排序按「板块内最好的一只标的」，再按 maxPicksPerBlock / maxBlocks 截断 */
  uniq.sort((a, b) => R.compareBlocksByBestPick(a, b));
  const keptBlocks = uniq.slice(0, cfg.maxBlocks);
  const cutBlocks = uniq.slice(cfg.maxBlocks);

  const blocks = [], picks = [], dropped = [];
  for (const bucket of keptBlocks) {
    const b = bucket.block;
    const kept = bucket.picks.slice(0, cfg.maxPicksPerBlock);
    const cut = bucket.picks.slice(cfg.maxPicksPerBlock);
    for (const p of bucket.picks) {
      p.block = b.name;
      p.blockType = b.type;
      p.blockCode = b.code;
    }
    picks.push(...kept);
    for (const p of cut) {
      droppedReasons['maxPicksPerBlock'] = (droppedReasons['maxPicksPerBlock'] || 0) + 1;
      dropped.push({
        code: p.code, name: p.name, block: b.name, pd1Chg: p.pd1Chg,
        rankInBlock: p.rankInBlock, reason: `maxPicksPerBlock>${cfg.maxPicksPerBlock}`,
      });
    }
    dropped.push(...bucket.dropped);
    blocks.push({
      code: b.code, name: b.name, type: b.type,
      chg: R.round(b.chg, 3), zt: b.zt,
      dde: b.dde === null ? null : Math.round(b.dde),
      flow: b.flow === null ? null : Math.round(b.flow),
      rank: b.rank, rankBase: b.rankBase, rankPct: R.round(b.rankPct, 5),
      viaSuperHot: b.viaSuperHot,
      conditions: b.conditions,
      pickCodes: kept.map((p) => p.code),
    });
  }
  for (const bucket of cutBlocks) {
    const b = bucket.block;
    for (const p of bucket.picks) {
      droppedReasons['maxBlocks'] = (droppedReasons['maxBlocks'] || 0) + 1;
      dropped.push({
        code: p.code, name: p.name, block: b.name, pd1Chg: p.pd1Chg,
        rankInBlock: p.rankInBlock, reason: `maxBlocks>${cfg.maxBlocks}`,
      });
    }
  }

  const plan = {
    schema: 2,
    planDate,
    sourceDate,
    generatedAt: new Date().toISOString(),
    noLookahead: true,
    blocks,
    picks,
    dropped,
    warnings,
    meta: {
      blocksCandidates: candBlocks.length,
      blocksPlanned: blocks.length,
      picksTotal: picks.length,
      /* 去重前计数：同一只票可能同时落在行业与概念两个候选板块里 */
      picksBeforeDedup: uniq.reduce((a, b) => a + b.picks.length, 0),
      stocksScanned,
      stocksMissing,
      droppedReasons,
      maxBlocks: cfg.maxBlocks,
      maxPicksPerBlock: cfg.maxPicksPerBlock,
    },
  };

  /* 无前视断言：命中即抛错，避免污染回放 */
  NF.assertNoLookahead(plan, planDate);
  return plan;
}

/* ---------------------------------------------------------------- 落盘 */

/**
 * 落盘：文件名用「计划夜 sourceDate」，**不用**「计划指向 planDate」。
 * 原因：收盘后立刻做计划时，次一交易日还不在交易日历里（planDate = null），
 * 用 planDate 命名会导致当天根本存不下计划。与线上 /api/plan 的口径保持一致。
 */
function writePlan(plan, dir) {
  const d = dir || PLAN_DIR;
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
  const file = path.join(d, `${plan.sourceDate}.json`);
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(plan, null, 2), 'utf8');
  fs.renameSync(tmp, file);
  return file;
}
/** @param {string} sourceDate 计划夜（不是计划指向的日期） */
function readPlan(sourceDate, dir) {
  const file = path.join(dir || PLAN_DIR, `${sourceDate}.json`);
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; }
}

module.exports = { buildPlan, writePlan, readPlan, getEnv, nextDate, prevDate, PLAN_DIR };
