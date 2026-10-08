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
    maxBlocks: 3,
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
    return `09:35 涨幅 < 0 或 09:35 未站上当日开盘价（允许的最小分歧 ${cfg.grade.deltaMin}）`;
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
    const withPicks = buckets.filter((b) => b.picks.length);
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
        probeBlocks: cfg.probeBlocks,
        maxBlocks: cfg.maxBlocks,
        maxPicksPerBlock: cfg.maxPicksPerBlock,
        source: 'v9/plan.html',
      },
    };
    const bad = findLookahead(plan, planDate);
    if (bad.length) {
      throw new Error('[no-lookahead] 计划对象含前视信息: ' + JSON.stringify(bad.slice(0, 3)));
    }
    return plan;
  }

  const PlanCore = {
    PLAN_CFG, TD_FORBIDDEN_KEYS, INTRADAY_RE, SLOT_RE,
    stripPrefix, isMainBoard, normCode, num, round, tierScore, parseRank,
    findLookahead, checkStock, planTypeOf, invalidIfOf, makePick, comparePicks,
    buildBlockBucket, assemblePlan,
  };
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
      const td = Dates.requestDate;
      const f = (tz) => dayjs(tz).format('YYYYMMDD');
      if (Dates.requestDate && f(Dates.requestDate) !== td) Dates.requestDate = f(Dates.requestDate);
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
      });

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
        const res = { 行业: [], 概念: [] };
        for (const bt of ['行业', '概念']) {
          const type = bt === '行业' ? 'block-行业' : 'block-概念';
          const qs = blockQuestions(type, dates);
          const rs = await runBatch('zhishu', qs, dates);
          const m0 = new Map(rs[0].map((it, i) => [it.code, { item: it, rank: i + 1 }]));
          const m1 = new Map(rs[1].map((it) => [it.code, it]));
          const m2 = new Map(rs[2].map((it) => [it.code, it]));
          m0.forEach((v0, code) => {
            if (!m1.has(code) || !m2.has(code)) return;
            const merged = Object.assign({}, v0.item, m1.get(code), m2.get(code));
            merged['昨日涨跌幅排名'] = v0.rank;
            const obj = {};
            handleRate(obj, Preselect.normalizeIndexFields(merged), 'block', dates);
            const ev = Preselect.evaluateBlockYesterday(obj, dates);
            if (!(ev.isYesterday || ev.isSuperHotBase)) return;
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
        if (!planDate) { S.error = '所选日期没有次一交易日（请选更早的日期），无法生成计划'; return; }

        S.isRequesting = true;
        S.plan = null; S.buckets = []; S.progress = []; S.savedFile = '';
        try {
          S.stage = '查询板块候选';
          log(`计划夜 ${dates.pd1} → 计划指向 ${planDate}`);
          const cand = await probeBlocks(dates);
          const all = [...cand.行业, ...cand.概念];
          S.blockRows = all;
          log(`板块候选：行业 ${cand.行业.length} + 概念 ${cand.概念.length} = ${all.length}`);

          /* 探针顺序：先按 涨停家数 → 昨日涨幅 排序；probeBlocks=null 时全部探查 */
          all.sort((a, b) => (b.zt - a.zt) || ((b.chg || 0) - (a.chg || 0)));
          const probe = cfg.probeBlocks == null ? all : all.slice(0, cfg.probeBlocks);
          log(`开始逐板块查询成员（${probe.length} 个板块 × 4 个问题）`);

          const buckets = [];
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
              log(`  ${b.name}：成员 ${bucket.scanned}，合格 ${bucket.picks.length}`);
            } catch (e) {
              log(`  ${b.name} 查询失败：${e.message}`);
            }
          }

          S.stage = '汇总计划';
          const plan = PlanCore.assemblePlan(buckets, dates.pd1, planDate, cfg, {
            blocksCandidates: all.length,
            blocksProbed: probe.length,
            warnings: probe.length < all.length ? [`probeBlocks=${cfg.probeBlocks}，仅探查前 ${probe.length} 个板块`] : [],
          });
          S.buckets = buckets;
          S.plan = plan;
          log(`计划生成：板块 ${plan.blocks.length}，标的 ${plan.picks.length}`);
          for (const p of plan.picks) log(`  计划标的 ${p.code} ${p.name} [${p.planType}] 板块内排名 ${p.rankInBlock}`);
        } catch (e) {
          S.error = e.message;
          log('失败：' + e.message);
        } finally {
          S.isRequesting = false;
          S.stage = '';
        }
      }

      /** 保存计划到 data/plan/{planDate}.json */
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

      /** 导出 JSON */
      function Export() {
        if (!S.plan) return;
        const blob = new Blob([JSON.stringify(S.plan, null, 2)], { type: 'application/json' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `plan-${S.plan.planDate}.json`;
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

      onMounted(async () => {
        setInterval(Intervals.update, 1000);
        Intervals.update();
        try { S.useProxy = await initProxyMode(); } catch (e) { S.useProxy = false; }
        await Dates.init();
        Dates.setShareDate();
      });

      return { Dates, S, Intervals, Submit, Save, Export, planGroups, cfg, precentformater, formatNumber };
    },
  };

  Vue.createApp(App).use(ElementPlus, { locale: ElementPlusLocaleZhCn }).mount('#app-plan');
})(typeof window !== 'undefined' ? window : globalThis);
