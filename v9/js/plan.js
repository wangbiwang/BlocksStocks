/**
 * V9 盘前计划层 —— 页面逻辑 + PlanCore 纯函数
 *
 * 定位：在计划夜（sourceDate，已收盘的交易日）收盘后产出一份计划，
 *       指向次一交易日（planDate）。判据与 v11/plan 完全同源，全部只用 ≤ sourceDate 的数据。
 *
 * 与「当日预筛」页的区别：
 *   预筛页输出的是「板块/个股候选布尔」，本页输出的是**计划对象**：
 *   定位到具体板块 + 板块内具体几只强势票 + 每只票的放弃条件，并落盘供次日验证。
 *
 * ⚠ 三处必须与 v11/plan/config.js 保持同值（本文件是浏览器侧副本，Node 侧不 import 浏览器代码）：
 *   PLAN_CFG 的阈值、forbidden 段、grade 段。
 *   一致性由 v9/test-plan-cases.js 用 v8/cache 原始响应离线核对。
 *
 * ⚠ 无前视：本页只允许使用 ≤ sourceDate 的字段；任何 `YYYYMMDD HH:MM` 槽位（09:35/09:33）在计划层禁用。
 *   实现上通过 PLAN.PD1_ONLY_KEYS 白名单 + assertNoLookahead 兜底。
 */
(function (global) {
  'use strict';

  /* ================================================================
   * PlanCore —— 纯函数（无 DOM、无网络，可被测试脚本直接 require 式调用）
   * ================================================================ */

  const PLAN_CFG = {
    blockCriteria: 'preselect',
    blockRankOrChgPctMax: null,
    /* ⚠ 本文件是浏览器侧**内联副本**，与 v11/plan/config.js 是两份来源，
       改动必须同步（v11/config.js 注释里「避免两处阈值分叉」并未覆盖这里）。
       2026-10-13 由 3 改为 5：原值导致 20240515 我爱我家被 maxBlocks 截断而落选，
       四案例闸门掉到 3/4。依据与代价见 v11/plan/config.js 同名字段注释。 */
    maxBlocks: 5,
    maxPicksPerBlock: 3,
    /* 探针板块数：null = 全部候选板块（与 v11 回放一致）；设数字则只探前 N 个，
       此时计划 meta.probeBlocks 会记录该值，回放需用同一值才能对齐。 */
    probeBlocks: null,
    pd1ChgMin: 7,
    rankInBlockMax: 5,
    requireDdePositive: true,
    requireFresh: true,
    heatMax: 500,
    mvMax: 500e8,
    mvMin: null,
    forbidden: {
      requireFlowPositive: false,
      requireMaAlignment: false,
      amtMin: null,
    },
    rankPctTiers: [
      { max: 0.01, score: 6 },
      { max: 0.02, score: 4 },
      { max: 0.05, score: 2 },
      { max: Infinity, score: 0 },
    ],
    mvTiers: [
      { max: 50e8, score: 2 },
      { max: 200e8, score: 4 },
      { max: 500e8, score: 2 },
      { max: Infinity, score: 0 },
    ],
    grade: { okChg0935Min: 2, weakDeltaMin: -3 },
  };

  /* plan 层禁用的字段名（全部为 td 派生量） */
  const TD_FORBIDDEN_KEYS = [
    'chg0935', 'chg0933', 'flow0935', 'dde0935', 'flow0933', 'dde0933',
    'delta', 'aboveOpen', 'openGapPct', 'isLimit0935', 'rank0935', 'tradeable',
  ];
  const INTRADAY_RE = /^\d{8} \d{2}:\d{2}$/;
  const SLOT_RE = /^(\d{8})(?: (\d{2}:\d{2}))?$/;

  function stripPrefix(c) { return String(c || '').replace(/^(sh|sz|bj)/i, ''); }
  function isMainBoard(c) { return /^(60|00)/.test(stripPrefix(c)); }
  function num(x) { const n = Number(x); return Number.isFinite(n) ? n : null; }
  function round(x, n) { const v = Number(x); return Number.isFinite(v) ? +v.toFixed(n == null ? 2 : n) : null; }

  /** 归一化代码：与 v11/data/build-members.js 的 normCode 保持一致 */
  function normCode(c) {
    const s = String(c || '').trim();
    if (/^(sh|sz|bj)/i.test(s)) return s.toLowerCase();
    if (/^[6]/.test(s)) return 'sh' + s;
    if (/^[03]/.test(s)) return 'sz' + s;
    if (/^[49]/.test(s)) return 'bj' + s;
    return null;
  }

  function tierScore(tiers, value) {
    if (value === null || value === undefined || !Number.isFinite(value)) return 0;
    for (const t of tiers) if (value <= t.max) return t.score;
    return 0;
  }

  /** 从问财返回的 "N/M" 排名列解析 */
  function parseRank(row, pd1) {
    const raw = row && row[`涨跌幅:前复权排名[${pd1}]`];
    if (raw == null) return { rank: null, rankBase: null };
    const m = String(raw).match(/^(\d+)\s*\/\s*(\d+)$/);
    return m ? { rank: +m[1], rankBase: +m[2] } : { rank: null, rankBase: null };
  }

  /** 递归检查计划对象里是否存在前视信息（分时槽位 / 未来槽位 / td 派生字段） */
  function findLookahead(node, planDate) {
    const bad = [];
    const walk = (n, p) => {
      if (n === null || typeof n !== 'object') return;
      if (Array.isArray(n)) { n.forEach((x, i) => walk(x, `${p}[${i}]`)); return; }
      for (const k of Object.keys(n)) {
        const key = String(k);
        if (INTRADAY_RE.test(key)) bad.push({ path: `${p}.${key}`, why: 'intraday-slot' });
        else {
          const m = key.match(SLOT_RE);
          if (m && planDate && key >= planDate) bad.push({ path: `${p}.${key}`, why: 'future-slot' });
        }
        if (TD_FORBIDDEN_KEYS.indexOf(key) >= 0) bad.push({ path: `${p}.${key}`, why: 'td-field' });
        walk(n[k], `${p}.${key}`);
      }
    };
    walk(node, '$');
    return bad;
  }

  /**
   * 个股硬门槛（与 v11/plan/universe.js evaluateStockPlan 同源）
   * @param {object} f       { code, main, pd1Chg, pd1ChgNorm, pd1LimitUp, pd1ContLimitUp, dde, heat, mv, rank, rankBase }
   * @returns {{pass:boolean, checks:object, warnings:string[]}}
   */
  function checkStock(f, cfg) {
    const w = [];
    const ch = {};
    ch.pd1Chg = f.pd1ChgNorm >= cfg.pd1ChgMin;
    ch.dde = !cfg.requireDdePositive ? true : (f.dde !== null && f.dde > 0);
    /* null 表示「不设上限」；缺失字段不判负并记 warning */
    ch.heat = (cfg.heatMax == null || f.heat === null) ? true : (f.heat <= cfg.heatMax);
    if (f.heat === null) w.push('heat-missing');
    ch.mvMax = (cfg.mvMax == null || f.mv === null) ? true : (f.mv <= cfg.mvMax);
    if (f.mv === null) w.push('mv-missing');
    ch.mvMin = cfg.mvMin == null ? true : (f.mv !== null && f.mv >= cfg.mvMin);
    /* 首发强：优先用「昨日涨停且前一日不得也涨停」（与 v11 侧同一口径，两边可对齐）；
       前一日数据缺失时退回「连板天数 ≤ 0」；两者都缺 → 不判负，记 warning。 */
    if (!cfg.requireFresh) ch.fresh = true;
    else if (typeof f.fresh === 'boolean') ch.fresh = f.fresh;
    else { ch.fresh = true; w.push('fresh-unknown'); }
    ch.__forbiddenOk = !cfg.forbidden.requireFlowPositive && !cfg.forbidden.requireMaAlignment
      && cfg.forbidden.amtMin == null;
    const pass = Object.keys(ch).every((k) => ch[k] === true);
    return { pass, checks: ch, warnings: w };
  }

  function planTypeOf(f, cfg) {
    if (f.pd1LimitUp && !(f.pd2LimitUp === true)) return '突破';
    if (!f.pd1LimitUp && f.pd1ChgNorm >= cfg.pd1ChgMin) return '跟随';
    return '低吸';
  }
  function invalidIfOf(cfg) {
    /* ⚠ 阈值在 PLAN_CFG.grade.weakDeltaMin，不是 grade.deltaMin —— 写错会渲染成 "undefined" */
    return `09:35 涨幅 < 0 或 09:35 未站上当日开盘价（允许的最小分歧 ${cfg.grade.weakDeltaMin}）`;
  }

  /** 组装一条计划标的（与 v11/plan/rank.js makePick 同源） */
  function makePick(f, cfg, rankInBlock) {
    const scores = {
      rankPct: tierScore(cfg.rankPctTiers, f.rank && f.rankBase ? f.rank / f.rankBase : null),
      mv: tierScore(cfg.mvTiers, f.mv),
    };
    return {
      code: f.code, name: f.name,
      pd1Chg: round(f.pd1Chg, 3), pd1ChgNorm: round(f.pd1ChgNorm, 3),
      rankInBlock,
      rank: f.rank, rankBase: f.rankBase,
      rankPct: f.rank && f.rankBase ? round(f.rank / f.rankBase, 5) : null,
      dde: f.dde === null ? null : Math.round(f.dde),
      flow: f.flow === null ? null : Math.round(f.flow),
      heat: f.heat,
      mv: f.mv === null ? null : Math.round(f.mv),
      close: f.close,
      pd1LimitUp: f.pd1LimitUp,
      contLimitUp: f.pd1ContLimitUp,
      planType: planTypeOf(f, cfg),
      invalidIf: invalidIfOf(cfg),
      scores,
      score: scores.rankPct + scores.mv,
    };
  }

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
   * 从「某个板块的个股查询结果」构建该板块的计划桶
   * @param {Array} rows      问财原始行（已 merge 的 4 个查询结果）
   * @param {string} pd1      计划夜
   * @param {object} dates    handleRate 需要的日期对象（pd1 = 计划夜）
   */
  function buildBlockBucket(rows, pd1, dates, cfg, blockMeta) {
    const feats = [];
    for (const row of rows) {
      const obj = {};
      handleRate(obj, row, 'stock', dates);
      const code = obj['code'];
      if (!code) continue;
      const d1 = obj[pd1] || {};
      const chg = num(d1.涨跌幅);
      if (chg === null) continue;
      const main = isMainBoard(code);
      const limit = main ? 9.5 : 19.5;
      const rk = parseRank(row, pd1);
      /* 连板天数：0 表示首发强；缺失（空串/undefined）→ null，由 checkStock 降级为不判负 */
      const contLimitUp = (d1.连板天数 === undefined || d1.连板天数 === '') ? null : num(d1.连板天数);
      /* 前一日涨跌幅：用于「昨日涨停时前一日不得也涨停」（与 v11/plan/universe.js 的 freshOk 同口径） */
      const d2 = obj[dates.pd2] || {};
      const hasPd2 = Object.prototype.hasOwnProperty.call(d2, '涨跌幅') && Number.isFinite(Number(d2.涨跌幅));
      const pd2Chg = hasPd2 ? Number(d2.涨跌幅) : null;
      const pd2LimitUp = hasPd2 && pd2Chg >= limit;
      const pd1LimitUp = chg >= limit;
      const fresh = hasPd2 ? !(pd1LimitUp && pd2LimitUp)
        : (Number.isFinite(contLimitUp) ? contLimitUp <= 0 : null);
      feats.push({
        code, name: obj['股票简称'] || '',
        main, limit,
        pd1Chg: chg,
        pd1ChgNorm: main ? chg : chg / 2,
        pd1LimitUp,
        /* pd2 已知时 fresh 由 pd2 判定（与 v11 同口径）；否则退回连板天数；都缺 → null 不判负 */
        pd1ContLimitUp: contLimitUp,
        pd2Chg, pd2LimitUp, fresh,
        dde: num(d1.大单净额), flow: num(d1.资金流向),
        /* ⚠ handleRate 对缺失字段回填 0（`num(...) || 0`），因此 0 必须还原成 null：
           否则「市值缺失」会被当成「<50 亿小盘」通过上限检查并拿到最高市值档分。 */
        heat: (function () { const v = num(d1.热度排名); return v && v > 0 ? v : null; })(),
        mv: (function () { const v = num(d1.流通市值); return v && v > 0 ? v : null; })(),
        close: num(d1.收盘价),
        rank: rk.rank, rankBase: rk.rankBase,
        contLimitUp,
      });
    }
    feats.sort((x, y) => y.pd1Chg - x.pd1Chg);
    const picks = [], dropped = [];
    for (let i = 0; i < feats.length; i++) {
      const f = feats[i];
      const rankInBlock = i + 1;
      const ev = checkStock(f, cfg);
      if (!ev.pass) {
        dropped.push({ code: f.code, name: f.name, pd1Chg: round(f.pd1Chg, 3), rankInBlock, reason: 'checks', checks: ev.checks, warnings: ev.warnings });
        continue;
      }
      if (rankInBlock > cfg.rankInBlockMax) {
        dropped.push({ code: f.code, name: f.name, pd1Chg: round(f.pd1Chg, 3), rankInBlock, reason: `rankInBlock>${cfg.rankInBlockMax}` });
        continue;
      }
      picks.push(makePick(Object.assign({}, f, { name: f.name }), cfg, rankInBlock));
    }
    picks.sort(comparePicks);
    return { block: blockMeta, picks, dropped, scanned: feats.length };
  }

  /** 汇总板块桶 → 计划对象（与 v11/plan/build.js 的截断逻辑同源） */
  function assemblePlan(buckets, sourceDate, planDate, cfg, extra) {
    /* 跨板块去重：同一只票只保留「板块内排名最优」的那一次（与 v11/backtest/engine.js:90-107 同口径）。
       一只票常同时属于行业与概念两个候选板块，不去重会在页面上重复出现、并虚增计划标的数。 */
    const bestByCode = new Map();   // code -> { bName, pick, others }
    for (const b of buckets) {
      for (const p of b.picks) {
        const cur = bestByCode.get(p.code);
        if (!cur) { bestByCode.set(p.code, { bName: b.block.name, pick: p, others: [] }); continue; }
        if (p.rankInBlock < cur.pick.rankInBlock) {
          cur.others.push(cur.bName);
          cur.bName = b.block.name;
          cur.pick = p;
        } else {
          cur.others.push(b.block.name);
        }
      }
    }
    const dedupMap = new Map();
    for (const b of buckets) dedupMap.set(b.block.name, { block: b.block, picks: [], dropped: b.dropped });
    for (const rec of bestByCode.values()) {
      rec.pick.alsoIn = rec.others;
      dedupMap.get(rec.bName).picks.push(rec.pick);
    }
    for (const v of dedupMap.values()) v.picks.sort(comparePicks);
    const uniq = [...dedupMap.values()].filter((x) => x.picks.length);

    const withPicks = uniq.filter((b) => b.picks.length);
    withPicks.sort((a, b) => (a.picks.length && b.picks.length ? comparePicks(a.picks[0], b.picks[0]) : 0));
    const keptBlocks = withPicks.slice(0, cfg.maxBlocks);
    const cutBlocks = withPicks.slice(cfg.maxBlocks);

    const blocks = [], picks = [], dropped = [];
    for (const bucket of keptBlocks) {
      const bm = bucket.block;
      const kept = bucket.picks.slice(0, cfg.maxPicksPerBlock);
      const cut = bucket.picks.slice(cfg.maxPicksPerBlock);
      for (const p of bucket.picks) { p.block = bm.name; p.blockType = bm.type; p.blockCode = bm.code; }
      picks.push(...kept);
      for (const p of cut) dropped.push({ code: p.code, name: p.name, block: bm.name, pd1Chg: p.pd1Chg, rankInBlock: p.rankInBlock, reason: `maxPicksPerBlock>${cfg.maxPicksPerBlock}` });
      dropped.push(...bucket.dropped.map((d) => Object.assign({ block: bm.name }, d)));
      blocks.push({
        code: bm.code, name: bm.name, type: bm.type,
        chg: round(bm.chg, 3), zt: bm.zt,
        dde: bm.dde === null ? null : Math.round(bm.dde),
        flow: bm.flow === null ? null : Math.round(bm.flow),
        rank: bm.rank, rankBase: bm.rankBase,
        rankPct: bm.rank && bm.rankBase ? round(bm.rank / bm.rankBase, 5) : null,
        viaSuperHot: bm.viaSuperHot,
        pickCodes: kept.map((p) => p.code),
      });
    }
    for (const bucket of cutBlocks) {
      for (const p of bucket.picks) dropped.push({ code: p.code, name: p.name, block: bucket.block.name, pd1Chg: p.pd1Chg, rankInBlock: p.rankInBlock, reason: `maxBlocks>${cfg.maxBlocks}` });
    }

    const plan = {
      schema: 2,
      planDate, sourceDate,
      generatedAt: new Date().toISOString(),
      noLookahead: true,
      blocks, picks, dropped,
      warnings: (extra && extra.warnings) || [],
      meta: {
        blocksCandidates: (extra && extra.blocksCandidates) || 0,
        blocksProbed: (extra && extra.blocksProbed) || 0,
        blocksPlanned: blocks.length,
        picksTotal: picks.length,
        /* 去重前计数：同一只票可能同时落在行业与概念两个候选板块里 */
        picksBeforeDedup: buckets.reduce((a, b) => a + b.picks.length, 0),
        /* planDate 可能为 null（刚收盘时次一交易日尚不可知）；文件按 sourceDate 命名，不依赖它 */
        planDateKnown: !!planDate,
        probeBlocks: cfg.probeBlocks,
        maxBlocks: cfg.maxBlocks,
        maxPicksPerBlock: cfg.maxPicksPerBlock,
        source: 'v9/plan.html',
      },
    };
    /* 无前视断言：以「计划夜」为界 —— 计划对象里不得出现任何 ≥ 计划夜的日期槽位。
       ⚠ 不能用 planDate 作界：刚收盘时次一交易日尚不可知，planDate 可能为 null。 */
    const bad = findLookahead(plan, sourceDate);
    if (bad.length) {
      throw new Error('[no-lookahead] 计划对象含前视信息: ' + JSON.stringify(bad.slice(0, 3)));
    }
    return plan;
  }

  /**
   * 把任意日期输入归一成 'YYYYMMDD' 字符串。
   * ⚠ 计划层的**所有**日期都必须先过这里：el-date-picker 的 v-model 给的是 Date 对象，
   *   直接拼进问句会得到 "涨跌幅:前复权[Thu Oct 08 2026 00:00:00 GMT+0800 (中国标准时间)]"，
   *   既让问句长度暴涨（问财报「免费版question字段长度过长」），又导致所有字段取不到值。
   */
  function toDate8(x) {
    if (x === null || x === undefined || x === '') return null;
    if (typeof x === 'string' && /^\d{8}$/.test(x)) return x;
    if (typeof x === 'string' && /^\d{4}-\d{2}-\d{2}/.test(x)) return x.slice(0, 10).replace(/-/g, '');
    if (typeof dayjs === 'function') {
      const d = dayjs(x);
      if (d && d.isValid()) return d.format('YYYYMMDD');
    }
    /* 兜底：Node（无 dayjs 全局）下也能用，便于离线测试该归一 */
    const dt = (x instanceof Date) ? x : new Date(x);
    if (isNaN(dt.getTime())) return null;
    const p = (n) => String(n).padStart(2, '0');
    return `${dt.getFullYear()}${p(dt.getMonth() + 1)}${p(dt.getDate())}`;
  }

  const PlanCore = {
    PLAN_CFG, TD_FORBIDDEN_KEYS, INTRADAY_RE, SLOT_RE,
    toDate8,
    stripPrefix, isMainBoard, normCode, num, round, tierScore, parseRank,
    findLookahead, checkStock, planTypeOf, invalidIfOf, makePick, comparePicks,
    buildBlockBucket, assemblePlan,
  };
  /* 暴露问句构造器给离线回归（v9/test-plan-cases.js）：用于断言问句长度与日期格式，
     这两个正是「免费版question字段长度过长」那条线上故障的直接原因。
     ⚠ 必须在 document 守卫之前挂载 —— 守卫之后在 Node 里走不到。
     下面两个函数是函数声明，会提升，此处可直接引用。 */
  PlanCore.blockQuestions = blockQuestions;
  PlanCore.stockPlanQuestions = stockPlanQuestions;
  global.PlanCore = PlanCore;

  /* ================================================================
   * 页面逻辑（仅当页面存在 #app-plan 时挂载）
   * ================================================================ */

  if (typeof document === 'undefined' || !document.getElementById('app-plan')) return;
  if (typeof Vue === 'undefined') return;

  const { createApp, reactive, computed, onMounted } = Vue;

  function fetchRetry(requestParams, question, options) {
    const o = options || {};
    const maxRetries = o.maxRetries == null ? 2 : o.maxRetries;
    return (async () => {
      let lastErr = null;
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        if (o.signal && o.signal.aborted) throw new DOMException('Request aborted', 'AbortError');
        try {
          if (attempt > 0) await new Promise((r) => setTimeout(r, 1200 * attempt));
          const reqConfig = hexin_vJsRequests(requestParams, question);
          const res = o.useProxy ? await proxyRequest(reqConfig, 25000) : await axios(reqConfig);
          const data = res && res.data && res.data.data && res.data.data.answer &&
            res.data.data.answer[0] && res.data.data.answer[0].txt &&
            res.data.data.answer[0].txt[0] && res.data.data.answer[0].txt[0].content &&
            res.data.data.answer[0].txt[0].content.components &&
            res.data.data.answer[0].txt[0].content.components[0] &&
            res.data.data.answer[0].txt[0].content.components[0].data &&
            res.data.data.answer[0].txt[0].content.components[0].data.datas;
          if (Array.isArray(data)) return data;
          lastErr = new Error('返回结构异常');
        } catch (e) {
          lastErr = e;
          if (e && e.name === 'AbortError') throw e;
        }
      }
      throw lastErr || new Error('查询失败');
    })();
  }

  const Dates = reactive({
    Today: dayjs().format('YYYYMMDD'),
    historicalDate: [],
    shareDate: {},
    requestDate: null,
    init: async () => {
      const FD = (await getLocalforage('Dates')) || { historicalDate: [] };
      try {
        const size = FD.historicalDate && FD.historicalDate.length > 0 ? 320 : (Number(dayjs().format('YYYY')) - 2021 + 1) * 270;
        const url = `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get?_var=kline_dayqfq&param=sh000001,day,,,${size},qfq`;
        const { status, data } = await axios.get(url);
        if (status === 200 && data) {
          const parsed = JSON.parse(String(data).replace('kline_dayqfq=', ''));
          const sh = parsed && parsed.data && parsed.data.sh000001;
          if (sh && sh.day) {
            const arr = sh.day.map((e) => dayjs(e[0]).format('YYYYMMDD'));
            /* 与 v9/js/preselect.js:104-105 同口径：盘中（市场状态含 open）时把今天补进日历，
               否则盘中选不中「今天」作为计划夜。收盘后腾讯日历本身已含当天。 */
            const mt = (sh.qt && sh.qt.market && sh.qt.market[0]) ? sh.qt.market[0].split('|') : [];
            if (mt[2] && mt[2].indexOf('open') >= 0) arr.push(dayjs().format('YYYYMMDD'));
            FD.historicalDate = [...new Set([...(FD.historicalDate || []), ...arr])].sort((a, b) => a - b);
            await setLocalforage('Dates', FD);
          }
        }
      } catch (e) { console.error('Dates.init', e); }
      Dates.historicalDate = FD.historicalDate || [];
      Dates.requestDate = Dates.requestDate || Dates.Today;
    },
    disabledDate: (time) => {
      const d = dayjs(time);
      const fmt = d.format('YYYYMMDD');
      if (d.isBefore('2021-01-01') || d.isAfter(dayjs()) || d.day() === 0 || d.day() === 6) return true;
      return Dates.historicalDate.indexOf(fmt) < 0;
    },
    setShareDate: () => {
      const list = Dates.historicalDate || [];
      /* ⚠ 先归一，再用；否则 shareDate 里存的会是 Date 对象（历史 bug：
         日志里显示 "计划夜 Thu Oct 08 2026 ..."，并且所有问句因日期过长被问财拒绝） */
      const td = toDate8(Dates.requestDate) || toDate8(Dates.Today);
      Dates.requestDate = td;
      const i = list.indexOf(td);
      const g = (k) => (i !== -1 && i + k >= 0 ? list[i + k] : null);
      Dates.shareDate = {
        td, pd1: g(-1), pd2: g(-2), pd3: g(-3), pd4: g(-4), nd1: g(1),
      };
    },
    /** 计划视角：把选中的日期当作计划夜，即 handleRate 里的 pd1 */
    planEvalDates: () => {
      const s = Dates.shareDate;
      return { td: s.td, pd1: s.td, pd2: s.pd1, pd3: s.pd2, pd4: s.pd3, nd1: s.nd1 };
    },
    /** 计划指向的交易日 = 选中日期的次一交易日 */
    nextTradingDay: () => (Dates.shareDate.nd1 || null),
  });

  /** 板块预筛（行业 + 概念，各 3 个问题） */
  function blockQuestions(type, d) {
    return Preselect.getYesterdayQuestions(type, d);
  }

  /**
   * 个股查询：在 preselect 的问题集上补 `${pd1}流通市值`（市值门槛需要锚定 pd1 的列），
   * 其余字段不变，保证与既有链路解析口径一致。
   * ⚠ 问财会把 a股市值(不含限售股) 当作「最新值」列自动返回（锚定运行日）；
   *    只有显式请求 `${pd1}流通市值` 才会返回锚定 pd1 的列，否则计划层应当视为缺失。
   */
  function stockPlanQuestions(blockType, blockName, d) {
    const base = Preselect.getYesterdayQuestions('stock', d, blockType, blockName).slice();
    const bf = blockType === '行业' ? '所属行业包含' : '所属概念包含';
    const pd1 = d.pd1;
    base[0] = `${pd1}涨跌幅降序;${pd1}涨跌幅资金流向大单净额;${pd1}流通市值;`
      + `${pd1}收盘价;${pd1}热度排名;${pd1}前5交易日区间最高价不复权;${pd1}成交量;`
      + `三级行业;行业概念主板创业非ST;${bf}${blockName}`;
    return base;
  }



  const App = {
    setup() {
      const S = reactive({
        isRequesting: false,
        stage: '',
        progress: [],
        blockRows: [],
        buckets: [],
        plan: null,
        savedFile: '',
        useProxy: false,
        error: '',
        showDropped: false,
        /* 只探前 N 个板块的话，未探查的板块会记在这里（便于核对覆盖面） */
        unprobedBlocks: [],
        /* 出现了、但没通过候选判定的板块（含「缺列被静默丢弃」这类） */
        rejectedBlocks: [],
        showRejected: false,
        /* 页面内存里的成员索引（仅本次运行有效，不落盘）：
           每只进入过已探查板块成员集的票 + 它的结局（pass / 被门槛剔除）。
           用途：输入代码或名称就能回答「它为什么没命中」，包括「通过了门槛但被名额截断」
           与「压根没进成员集」这两种在 plan.dropped 里看不到的情况。 */
        memberIndex: [],
        /* 自查输入框：代码（可只输后 4 位）或名称 */
        lookup: '',
      });

      /* 个股硬门槛的中文说明：把 dropped[].reason 里的 checks 键翻成人话，
         否则「为什么这只没入选」要去读代码才能回答。 */
      const CHECK_LABELS = {
        pd1Chg: '归一昨日涨幅 < 下限',
        dde: '昨日大单净额 ≤ 0',
        heat: '热度排名 > 上限',
        mvMax: '流通市值 > 上限',
        mvMin: '流通市值 < 下限',
        fresh: '前一日也涨停（不是首次强）',
        __forbiddenOk: '被明确禁用的否决项被启用了',
      };
      /** checks 对象 → 未通过的检查项中文（checkStock 的键名见 PlanCore.checkStock） */
      function failedChecks(checks) {
        if (!checks) return [];
        return Object.keys(checks)
          .filter((k) => checks[k] !== true)
          .map((k) => CHECK_LABELS[k] || k);
      }
      /**
       * dropped[] 一行的中文原因。
       * reason 的取值来自 PlanCore：'checks'（配 checks 对象）、
       * `rankInBlock>N` / `maxPicksPerBlock>N` / `maxBlocks>N`；
       * 另兼容 v11 侧的 `checks:pd1Chg+heat` 字符串形式。
       */
      function dropReasonText(row) {
        if (!row) return '';
        const r = String(row.reason || '');
        const m = r.match(/^([A-Za-z_]+)>(.+)$/);
        if (m) {
          const n = m[2];
          if (m[1] === 'rankInBlock') return `板块内排名超上限（排名 > ${n}）`;
          if (m[1] === 'maxPicksPerBlock') return `同板块内超计划数（每板块只取前 ${n} 只）`;
          if (m[1] === 'maxBlocks') return `板块未纳入计划（最多计划 ${n} 个板块）`;
          return r;
        }
        if (r.indexOf('checks:') === 0) {
          const ks = r.slice(7).split('+').filter(Boolean);
          return ks.length ? ks.map((k) => CHECK_LABELS[k] || k).join('；') : '未通过硬门槛';
        }
        if (r === 'checks') {
          const parts = failedChecks(row.checks);
          return parts.length ? parts.join('；') : '未通过硬门槛';
        }
        return r;
      }

      /**
       * 自查：输入代码/名称 → 判定它在本次计划里的结局。
       * 覆盖 4 种情况，后两种是 plan.dropped 看不到的（也是「明明很强却没命中」的常见原因）：
       *   picked  已命中（计划标的）
       *   drop    进了成员集但被硬门槛剔除（给出具体检查项）
       *   cut     过了硬门槛但被名额/去重截断
       *   absent  没进任何已探查板块的成员集（问句未返回，或所属板块未探查/查询失败）
       */
      function explainStock(q, plan, memberIndex, unprobedBlocks) {
        const needle = String(q || '').trim();
        if (!needle) return null;
        const has = (o) => String(o.code || '').indexOf(needle) >= 0 || String(o.name || '').indexOf(needle) >= 0;
        if (plan) {
          const picked = plan.picks.filter(has);
          if (picked.length) return { status: 'picked', text: '已命中（计划标的）', rows: picked };
          const visible = plan.dropped.filter(has);
          if (visible.length) {
            return { status: 'drop', text: '未命中：进了候选板块成员，被剔除', rows: visible };
          }
        }
        const idx = (memberIndex || []).filter(has);
        if (idx.length) {
          const droppedRows = idx.filter((x) => x.status === 'drop');
          if (droppedRows.length) {
            return {
              status: 'drop',
              text: '未命中：进了候选板块成员，但被剔除（所在板块最终未纳入计划）',
              rows: droppedRows,
            };
          }
          return {
            status: 'cut',
            text: '未命中：过了硬门槛，但被「每板块名额 / 板块数上限 / 跨板块去重」截断',
            rows: idx,
          };
        }
        return {
          status: 'absent',
          text: '未命中：没出现在任何已探查板块的成员里。'
            + '下一步核对上面的「未进候选板块 / 未探查板块」名单里有没有它所属的板块，'
            + '以及日志里有没有该板块的「查询失败」。',
          rows: [],
        };
      }

      const Intervals = reactive({
        time: '-',
        update: () => (Intervals.time = dayjs().format('YYYY-MM-DD HH:mm:ss')),
      });

      const cfg = PlanCore.PLAN_CFG;
      const log = (s) => { S.progress.push(`${dayjs().format('HH:mm:ss')} ${s}`); if (S.progress.length > 200) S.progress.shift(); };

      /** 依次执行一批问题（串行，降低被限流概率） */
      async function runBatch(type, questions, dates) {
        const out = [];
        for (let i = 0; i < questions.length; i++) {
          out.push(await fetchRetry(type, questions[i], { useProxy: S.useProxy }));
        }
        return out;
      }

      /** 行业 / 概念候选 */
      async function probeBlocks(dates) {
        /* rejected 记录「本来出现在结果里、却没进候选」的板块。
           这些板块是静默丢弃的，不记下来就永远查不出「为什么某只票没命中」的上一层原因：
           票所在的板块压根没进候选，成员查询根本没跑。 */
        const res = { 行业: [], 概念: [], rejected: [] };
        for (const bt of ['行业', '概念']) {
          const type = bt === '行业' ? 'block-行业' : 'block-概念';
          const qs = blockQuestions(type, dates);
          const rs = await runBatch('zhishu', qs, dates);
          const m0 = new Map(rs[0].map((it, i) => [it.code, { item: it, rank: i + 1 }]));
          const m1 = new Map(rs[1].map((it) => [it.code, it]));
          const m2 = new Map(rs[2].map((it) => [it.code, it]));
          m0.forEach((v0, code) => {
            const name0 = (v0.item && v0.item['指数简称']) || code;
            /* 三份结果缺任一份即丢弃（列不齐无法判定）。
               注意问句 2 提供「资金流向 / 大单净额」，缺它的板块 superHotBase 必假，
               只能靠 isYesterday 通路入选 —— 20240515 的「房地产」就是这种依赖。 */
            if (!m1.has(code) || !m2.has(code)) {
              const miss = [];
              if (!m1.has(code)) miss.push('MACD 列');
              if (!m2.has(code)) miss.push('资金流向/大单净额列');
              res.rejected.push({ name: name0, type: bt, why: 'missing-column', detail: '缺 ' + miss.join('、') });
              return;
            }
            const merged = Object.assign({}, v0.item, m1.get(code), m2.get(code));
            merged['昨日涨跌幅排名'] = v0.rank;
            const obj = {};
            handleRate(obj, Preselect.normalizeIndexFields(merged), 'block', dates);
            const ev = Preselect.evaluateBlockYesterday(obj, dates);
            if (!(ev.isYesterday || ev.isSuperHotBase)) {
              const failed = Object.keys(ev.conditions || {}).filter((k) => ev.conditions[k] !== true);
              res.rejected.push({
                name: obj['指数简称'] || name0, type: bt, why: 'not-candidate',
                detail: failed.length ? '未通过：' + failed.join(',') : '',
              });
              return;
            }
            res[bt].push({
              code, name: obj['指数简称'] || merged['指数简称'], type: bt,
              __obj: obj,
              chg: obj[dates.pd1] && obj[dates.pd1].涨跌幅,
              zt: obj.limitUpCount || 0,
              dde: obj[dates.pd1] && obj[dates.pd1].大单净额,
              flow: obj[dates.pd1] && obj[dates.pd1].资金流向,
              rank: obj['昨日涨跌幅排名'] || 9999,
              viaSuperHot: !ev.isYesterday && ev.isSuperHotBase,
              conditions: ev.conditions,
            });
          });
        }
        return res;
      }

      /** 生成计划 */
      async function Submit() {
        if (S.isRequesting) return;
        Dates.setShareDate();
        const dates = Dates.planEvalDates();
        const planDate = Dates.nextTradingDay();
        S.error = '';
        if (!dates.pd1) { S.error = '请选择一个历史交易日（该日将作为计划夜）'; return; }
        /* planDate 允许为 null：刚收盘时日历里还没有次一交易日（这属于正常情况，不是错误）。
           计划文件按「计划夜」命名，因此不依赖它。 */

        S.isRequesting = true;
        S.plan = null; S.buckets = []; S.progress = []; S.savedFile = '';
        S.memberIndex = []; S.unprobedBlocks = []; S.lookup = ''; S.rejectedBlocks = [];
        try {
          S.stage = '查询板块候选';
          log(`计划夜 ${dates.pd1} → 计划指向 ${planDate || '（日历未含，下一个交易日）'}`);
          if (!planDate) log('提示：次一交易日尚不可知，计划将以计划夜命名保存（次日验证页会自动按前一交易日读取）');
          const cand = await probeBlocks(dates);
          const all = [...cand.行业, ...cand.概念];
          S.blockRows = all;
          S.rejectedBlocks = cand.rejected || [];
          log(`板块候选：行业 ${cand.行业.length} + 概念 ${cand.概念.length} = ${all.length}`);
          if (S.rejectedBlocks.length) {
            log(`未进候选的板块 ${S.rejectedBlocks.length} 个（页面「未进候选板块」可展开名单核对）`);
          }

          /* 探针顺序：先按 涨停家数 → 昨日涨幅 排序；probeBlocks=null 时全部探查 */
          all.sort((a, b) => (b.zt - a.zt) || ((b.chg || 0) - (a.chg || 0)));
          const probe = cfg.probeBlocks == null ? all : all.slice(0, cfg.probeBlocks);
          /* 未探查的板块记下来：它们的成员根本没被查询过，
             「某只票没命中」如果是这类原因，页面上要能看见。 */
          S.unprobedBlocks = all.slice(probe.length).map((b) => b.name);
          if (S.unprobedBlocks.length) {
            log(`未探查板块 ${S.unprobedBlocks.length} 个（probeBlocks=${cfg.probeBlocks}）：${S.unprobedBlocks.join('、')}`);
          }
          log(`开始逐板块查询成员（${probe.length} 个板块 × 4 个问题）`);

          const buckets = [];
          const memberIndex = [];
          for (let i = 0; i < probe.length; i++) {
            const b = probe[i];
            S.stage = `查询板块成员 ${i + 1}/${probe.length}：${b.name}`;
            try {
              const qs = stockPlanQuestions(b.type, b.name, dates);
              const rs = await runBatch('stock', qs, dates);
              /* 三份结果按 code 合并（与 preselect 的 Stocks.dataHandler 同构） */
              const m0 = new Map(rs[0].map((it, idx) => [it.code, Object.assign({}, it, { '昨日涨跌幅排名': idx + 1 })]));
              for (let k = 1; k < rs.length; k++) {
                for (const it of rs[k]) {
                  const cur = m0.get(it.code);
                  if (cur) Object.assign(cur, it);
                }
              }
              const rows = [...m0.values()];
              const bucket = PlanCore.buildBlockBucket(rows, dates.pd1, dates, cfg, {
                code: b.code, name: b.name, type: b.type,
                chg: b.chg, zt: b.zt, dde: b.dde, flow: b.flow,
                rank: b.rank, rankBase: null, viaSuperHot: b.viaSuperHot,
              });
              buckets.push(bucket);
              /* 成员结局记进页面内存索引（不落盘）：
                 picks = 过了硬门槛；dropped = 被剔除（带具体检查项）。
                 注意 assemblePlan 里「板块数超限」的板块其成员剔除记录不会进 plan.dropped，
                 所以自查要用这个索引，才不至于把「明明被门槛拦下」误判成「没进成员集」。 */
              for (const p of bucket.picks) {
                memberIndex.push({ block: b.name, code: p.code, name: p.name, pd1Chg: p.pd1Chg, rankInBlock: p.rankInBlock, status: 'pass' });
              }
              for (const d of bucket.dropped) {
                memberIndex.push({ block: b.name, code: d.code, name: d.name, pd1Chg: d.pd1Chg, rankInBlock: d.rankInBlock, status: 'drop', reason: d.reason, checks: d.checks });
              }
              log(`  ${b.name}：成员 ${bucket.scanned}，合格 ${bucket.picks.length}`);
            } catch (e) {
              log(`  ${b.name} 查询失败：${e.message}`);
            }
          }

          S.stage = '汇总计划';
          const plan = PlanCore.assemblePlan(buckets, dates.pd1, planDate, cfg, {
            blocksCandidates: all.length,
            blocksProbed: probe.length,
            warnings: [].concat(
              probe.length < all.length ? [`probeBlocks=${cfg.probeBlocks}，仅探查前 ${probe.length} 个板块`] : [],
              planDate ? [] : ['planDate-unknown：计划夜刚收盘，次一交易日尚不可知；文件按计划夜命名'],
            ),
          });
          S.buckets = buckets;
          S.plan = plan;
          S.memberIndex = memberIndex;
          log(`计划生成：板块 ${plan.blocks.length}，标的 ${plan.picks.length}`);
          log(`成员索引 ${memberIndex.length} 条：输入代码/名称可查「为什么没命中」（含被门槛剔除与名额截断）`);
          for (const p of plan.picks) log(`  计划标的 ${p.code} ${p.name} [${p.planType}] 板块内排名 ${p.rankInBlock}`);
        } catch (e) {
          S.error = e.message;
          log('失败：' + e.message);
        } finally {
          S.isRequesting = false;
          S.stage = '';
        }
      }

      /** 保存计划到 data/plan/{sourceDate}.json（按计划夜命名 —— 计划指向的次一交易日刚收盘时不可知） */
      async function Save() {
        if (!S.plan) return;
        try {
          const resp = await fetch('/api/plan', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(S.plan),
          });
          const j = await resp.json();
          if (j.ok) { S.savedFile = j.file; log('已保存 ' + j.file); }
          else { S.error = j.error || '保存失败'; }
        } catch (e) { S.error = e.message; }
      }

      /* ================================================================
       * 个股走势弹窗（hover 股票名称触发）
       * 复用 v9/js/kline.js 的 KlinePopover，与 v9/index.html 同一套接法。
       * 锚点日期取「计划夜」—— 计划的数据截止日就是它。
       * ================================================================ */
      const showStockKline = (row, event) => {
        if (typeof KlinePopover === 'undefined' || !row || !row.code) return;
        KlinePopover.show({
          code: row.code,
          name: row.name,
          anchor: event && event.currentTarget,
          date: Dates.shareDate.td,
        });
      };
      const hideStockKline = () => {
        if (typeof KlinePopover === 'undefined') return;
        KlinePopover.scheduleHide(180);
      };

      /** 导出 JSON */
      function Export() {
        if (!S.plan) return;
        const blob = new Blob([JSON.stringify(S.plan, null, 2)], { type: 'application/json' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `plan-${S.plan.sourceDate}.json`;
        a.click();
        URL.revokeObjectURL(a.href);
      }

      const planGroups = computed(() => {
        if (!S.plan) return [];
        return S.plan.blocks.map((b) => ({
          block: b,
          picks: S.plan.picks.filter((p) => p.block === b.name),
        }));
      });

      /**
       * 「未命中」明细数据源（页面展示用，不落盘）。
       * 优先用本次运行的成员索引（最全：含被门槛剔除 + 过了门槛但被名额截断的两类），
       * 索引为空时（例如以后从文件读回计划）退回 plan.dropped。
       */
      const droppedRows = computed(() => {
        if (!S.plan) return [];
        const picked = new Set(S.plan.picks.map((p) => p.code));
        const plannedBlocks = new Set(S.plan.blocks.map((b) => b.name));
        const idx = S.memberIndex || [];
        if (idx.length) {
          const rows = [];
          for (const m of idx) {
            if (m.status === 'drop') {
              rows.push({ block: m.block, code: m.code, name: m.name, pd1Chg: m.pd1Chg, rankInBlock: m.rankInBlock, outcome: '门槛', reason: m.reason, checks: m.checks });
            } else if (!picked.has(m.code)) {
              /* 过了硬门槛却没进计划：要么同板块内名额不够（或跨板块去重），
                 要么整个板块都没进前 maxBlocks 个。两者对「为什么没命中」是不同答案。 */
              const kind = plannedBlocks.has(m.block) ? '名额' : '板块';
              rows.push({ block: m.block, code: m.code, name: m.name, pd1Chg: m.pd1Chg, rankInBlock: m.rankInBlock, outcome: kind, reason: '', checks: null });
            }
          }
          return rows;
        }
        return S.plan.dropped.map((d) => Object.assign({ outcome: '剔除' }, d));
      });

      /** 未命中明细里一行的中文说明（含「过了门槛但被截断」「已命中」这两类没有 reason 的情况） */
      function dropRowText(row) {
        if (!row) return '';
        if (row.outcome === '名额') return '过了硬门槛：同板块内名额不够（或跨板块去重）';
        if (row.outcome === '板块') return '过了硬门槛：所在板块未纳入计划（超出板块数上限）';
        if (row.status === 'pass') return '过了硬门槛，但未进入最终计划（名额或板块数截断）';
        if (row.planType) return `已命中（计划标的：${row.planType}）`;
        return dropReasonText(row);
      }

      /** 输入代码/名称 → 该股在本次计划里的结局（picked / drop / cut / absent） */
      const lookupResult = computed(() => explainStock(S.lookup, S.plan, S.memberIndex, S.unprobedBlocks));

      /** 「未进候选板块」名单的纯文本（在 JS 里拼好，模板只做插值） */
      const rejectedText = computed(() => (S.rejectedBlocks || [])
        .map((r) => `${r.type} ${r.name}${r.detail ? '（' + r.detail + '）' : ''}`)
        .join('\n'));

      onMounted(async () => {
        setInterval(Intervals.update, 1000);
        Intervals.update();
        try { S.useProxy = await initProxyMode(); } catch (e) { S.useProxy = false; }
        await Dates.init();
        Dates.setShareDate();
      });

      return {
        Dates, S, Intervals, Submit, Save, Export, planGroups, cfg,
        precentformater, formatNumber, showStockKline, hideStockKline,
        dropReasonText, dropRowText, droppedRows, lookupResult, rejectedText,
      };
    },
  };

  Vue.createApp(App).use(ElementPlus, { locale: ElementPlusLocaleZhCn }).mount('#app-plan');
})(typeof window !== 'undefined' ? window : globalThis);
