/**
 * V9 盘前计划层 —— 次日验证页面逻辑 + PlanVerify 纯函数
 *
 * 用途：次日盘中/盘后，把昨晚保存的计划与当日实际表现对照，给出三档结论。
 *
 * 关键约定（与 v11/plan/verify.js 同源）：
 *   1. **计划里的每一只标的都必须出现在结果里**，含 `nodata`（未触发/无数据）。
 *      这是本页存在的意义：旧链路里「计划中有、今天没命中」的票会直接从页面消失，无法对照。
 *   2. 分档：
 *        invalid（失效）：09:35 涨幅 < 0
 *        ok     （符合）：09:35 涨幅 ≥ okChg0935Min 且 站上当日开盘价 且 未走弱
 *        weak   （走弱）：其余
 *   3. 缺失不判负：开盘跳空未知（取不到 K 线）时该子条件不参与判定，只在 why 里标注。
 *   4. 入场价 = 计划夜收盘价 × (1 + 09:35涨幅)，与 V11 回测引擎同口径。
 */
(function (global) {
  'use strict';

  /* ================================================================ PlanVerify 纯函数 */

  const KL_URL = 'https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get';

  /** 解析腾讯日线：返回 [{date, open, close, high, low}] 升序 */
  function parseKline(raw, code) {
    try {
      const parsed = JSON.parse(String(raw).replace('kline_dayqfq=', ''));
      const node = parsed && parsed.data && parsed.data[code];
      const day = node && (node.day || node.qfqday);
      if (!Array.isArray(day)) return [];
      return day.map((b) => ({
        date: String(b[0]).replace(/-/g, ''),
        open: Number(b[1]), close: Number(b[2]), high: Number(b[3]), low: Number(b[4]),
      }));
    } catch (e) { return []; }
  }

  /**
   * 分档（与 v11/plan/verify.js gradeStatus 同源）
   */
  function gradeStatus(tdFeat, cfg) {
    if (!tdFeat || !Number.isFinite(tdFeat.chg0935)) return { status: 'nodata', why: 'no-0935' };
    const g = cfg.grade;
    const c35 = tdFeat.chg0935;
    if (c35 < 0) return { status: 'invalid', why: 'chg0935<0' };
    const aboveOpen = tdFeat.aboveOpen;      // true / false / null（缺 K 线 → 未知）
    const deltaOk = !Number.isFinite(tdFeat.delta) || tdFeat.delta >= g.weakDeltaMin;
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
   * 用当日 09:35 快照 + K 线验证一只计划标的
   * @param {object} pick  计划标的
   * @param {object} tdRow 当日问财原始行（含 `${td} 09:35` / `${td} 09:33` 字段）
   * @param {string} td    当日
   * @param {Array}  bars  该股腾讯日线（升序，含 td 与前一交易日）
   * @param {object} cfg   PlanCore.PLAN_CFG
   */
  function verifyPick(pick, tdRow, td, bars, cfg) {
    const PC = global.PlanCore;
    const isMain = PC ? PC.isMainBoard(pick.code) : /^(60|00)/.test(String(pick.code).replace(/^(sh|sz|bj)/, ''));
    const limit = isMain ? 9.5 : 19.5;
    const obj = {};
    if (tdRow && typeof handleRate === 'function' && global.PlanVerifyDates) {
      handleRate(obj, tdRow, 'stock', global.PlanVerifyDates);
    }
    const raw35 = obj[`${td} 09:35`] || {};
    const raw33 = obj[`${td} 09:33`] || {};
    const chg0935 = Number.isFinite(Number(raw35.涨跌幅)) ? Number(raw35.涨跌幅) : NaN;
    const chg0933 = Number.isFinite(Number(raw33.涨跌幅)) ? Number(raw33.涨跌幅) : NaN;
    const delta = (Number.isFinite(chg0935) && Number.isFinite(chg0933)) ? chg0935 - chg0933 : NaN;

    /* K 线定位 td */
    let prevClose = NaN, open = NaN, close = NaN, openGapPct = NaN, entry = NaN, ret1 = NaN, ret3 = NaN, ret5 = NaN;
    if (Array.isArray(bars) && bars.length) {
      const i = bars.findIndex((b) => b.date === td);
      if (i >= 1) {
        prevClose = bars[i - 1].close;
        open = bars[i].open;
        close = bars[i].close;
        if (prevClose > 0) {
          openGapPct = (open / prevClose - 1) * 100;
          if (Number.isFinite(chg0935)) entry = prevClose * (1 + chg0935 / 100);
        }
        const at = (n) => (i + n - 1 < bars.length ? bars[i + n - 1].close : NaN);
        if (Number.isFinite(entry)) {
          const c1 = at(1), c3 = at(3), c5 = at(5);
          if (Number.isFinite(c1)) ret1 = (c1 / entry - 1) * 100;
          if (Number.isFinite(c3)) ret3 = (c3 / entry - 1) * 100;
          if (Number.isFinite(c5)) ret5 = (c5 / entry - 1) * 100;
        }
      }
    }
    const aboveOpen = (Number.isFinite(openGapPct) && Number.isFinite(chg0935)) ? (chg0935 > openGapPct) : null;
    const g = gradeStatus({ chg0935, delta, aboveOpen }, cfg);
    return {
      code: pick.code, name: pick.name, block: pick.block, blockType: pick.blockType,
      planType: pick.planType, rankInBlock: pick.rankInBlock, pd1ChgNorm: pick.pd1ChgNorm,
      planSourceDate: pick.sourceDate || null,
      status: g.status, why: g.why,
      td: {
        chg0935: Number.isFinite(chg0935) ? +chg0935.toFixed(3) : null,
        chg0933: Number.isFinite(chg0933) ? +chg0933.toFixed(3) : null,
        delta: Number.isFinite(delta) ? +delta.toFixed(3) : null,
        openGapPct: Number.isFinite(openGapPct) ? +openGapPct.toFixed(3) : null,
        aboveOpen,
        rank: raw35.rank != null ? raw35.rank : null,
      },
      prevClose: Number.isFinite(prevClose) ? +prevClose.toFixed(3) : null,
      open: Number.isFinite(open) ? +open.toFixed(3) : null,
      close: Number.isFinite(close) ? +close.toFixed(3) : null,
      entry: Number.isFinite(entry) ? +entry.toFixed(3) : null,
      ret1: Number.isFinite(ret1) ? +ret1.toFixed(3) : null,
      ret3: Number.isFinite(ret3) ? +ret3.toFixed(3) : null,
      ret5: Number.isFinite(ret5) ? +ret5.toFixed(3) : null,
      sealedAt0935: Number.isFinite(chg0935) ? (chg0935 >= limit) : null,
      tradeable: Number.isFinite(chg0935) ? (chg0935 < limit) : null,
      dataQuality: {
        noKline: !(Array.isArray(bars) && bars.length && bars.some((b) => b.date === td)),
        no0933: !Number.isFinite(chg0933),
        deltaDegenerate: Number.isFinite(delta) && delta === 0,
      },
    };
  }

  /**
   * 汇总：保留全部计划标的
   * @param {object} plan   计划对象
   * @param {Array}  rows   当日问财原始行（所有被查询板块的合并结果）
   * @param {string} td     当日
   * @param {object} barsByCode  { code: bars }
   * @param {object} cfg
   */
  function verifyPlan(plan, rows, td, barsByCode, cfg) {
    const byCode = new Map();
    for (const r of rows || []) {
      const key = r && (r.code || r['股票代码']);
      if (key) byCode.set(String(key), r);
    }
    const picks = plan.picks.map((p) => verifyPick(p, byCode.get(p.code), td, (barsByCode || {})[p.code], cfg));
    const by = { ok: [], weak: [], invalid: [], nodata: [] };
    for (const r of picks) by[r.status].push(r);
    const mean = (arr, k) => {
      const v = arr.map((x) => x[k]).filter((x) => Number.isFinite(x));
      return v.length ? +(v.reduce((a, b) => a + b, 0) / v.length).toFixed(3) : null;
    };
    const win = (arr, k) => {
      const v = arr.map((x) => x[k]).filter((x) => Number.isFinite(x));
      return v.length ? +((v.filter((x) => x > 0).length / v.length) * 100).toFixed(1) : null;
    };
    const tradable = picks.filter((r) => r.tradeable === true);
    return {
      planDate: plan.planDate,
      sourceDate: plan.sourceDate,
      picks,
      summary: {
        total: picks.length,
        counts: { ok: by.ok.length, weak: by.weak.length, invalid: by.invalid.length, nodata: by.nodata.length },
        ok: { n: by.ok.length, winRate1: win(by.ok, 'ret1'), mean1: mean(by.ok, 'ret1'), mean3: mean(by.ok, 'ret3') },
        weak: { n: by.weak.length, winRate1: win(by.weak, 'ret1'), mean1: mean(by.weak, 'ret1') },
        invalid: { n: by.invalid.length, winRate1: win(by.invalid, 'ret1'), mean1: mean(by.invalid, 'ret1') },
        all: { n: picks.length, winRate1: win(picks, 'ret1'), mean1: mean(picks, 'ret1'), mean3: mean(picks, 'ret3'), mean5: mean(picks, 'ret5') },
        tradeable: { n: tradable.length, winRate1: win(tradable, 'ret1'), mean1: mean(tradable, 'ret1') },
        dataQuality: {
          noKline: picks.filter((r) => r.dataQuality.noKline).length,
          no0933: picks.filter((r) => r.dataQuality.no0933).length,
          deltaDegenerate: picks.filter((r) => r.dataQuality.deltaDegenerate).length,
        },
      },
    };
  }

  global.PlanVerify = { parseKline, gradeStatus, verifyPick, verifyPlan, KL_URL };

  /* ================================================================ 页面（仅当存在 #app-verify） */

  if (typeof document === 'undefined' || !document.getElementById('app-verify')) return;
  if (typeof Vue === 'undefined') return;

  const { createApp, reactive, onMounted } = Vue;

  async function loadKline(code) {
    const url = `${KL_URL}?_var=kline_dayqfq&param=${code},day,,,30,qfq`;
    const { status, data } = await axios.get(url);
    if (status !== 200) return [];
    return PlanVerify.parseKline(data, code);
  }

  const App = {
    setup() {
      const S = reactive({
        plan: null,
        result: null,
        loadingKline: false,
        isRequesting: false,
        logLines: [],
        error: '',
        useProxy: false,
        planFileMissing: false,
      });
      const Intervals = reactive({ time: '-', update: () => (Intervals.time = dayjs().format('YYYY-MM-DD HH:mm:ss')) });

      const Dates = reactive({
        Today: dayjs().format('YYYYMMDD'),
        historicalDate: [],
        requestDate: null,
        shareDate: {},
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
                   否则盘中选不中今天做验证。收盘后腾讯日历本身已含当天。 */
                const mt = (sh.qt && sh.qt.market && sh.qt.market[0]) ? sh.qt.market[0].split('|') : [];
                if (mt[2] && mt[2].indexOf('open') >= 0) arr.push(dayjs().format('YYYYMMDD'));
                FD.historicalDate = [...new Set([...(FD.historicalDate || []), ...arr])].sort();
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
          /* ⚠ 统一走 PlanCore.toDate8 归一：el-date-picker 的 v-model 是 Date 对象，
             直接拼进问句会因日期过长被问财拒绝（同 plan.js 的历史故障） */
          const td = global.PlanCore.toDate8(Dates.requestDate) || global.PlanCore.toDate8(Dates.Today);
          Dates.requestDate = td;
          const i = list.indexOf(td);
          const g = (k) => (i !== -1 && i + k >= 0 ? list[i + k] : null);
          Dates.shareDate = { td, pd1: g(-1), pd2: g(-2) };
          /* handleRate 需要 td / pd1 / pd2 齐全；验证层只用 td 的分时字段与 pd1 作参照 */
          global.PlanVerifyDates = { td, pd1: g(-1), pd2: g(-2), pd3: g(-3), pd4: g(-4), nd1: g(1) };
        },
      });

      const log = (s) => { S.logLines.push(`${dayjs().format('HH:mm:ss')} ${s}`); if (S.logLines.length > 200) S.logLines.shift(); };

      /** 拉取当日 09:35 数据：按计划涉及的板块逐个查询，再合并 */
      async function fetchToday(plan, td) {
        const PC = global.PlanCore;
        const dates = { td, pd1: Dates.shareDate.pd1, pd2: Dates.shareDate.pd2, pd3: null, pd4: null, nd1: null };
        const out = [];
        const blocks = plan.blocks || [];
        for (let i = 0; i < blocks.length; i++) {
          const b = blocks[i];
          const bf = b.type === '行业' ? '所属行业包含' : '所属概念包含';
          const q = `${td} 09:35涨跌幅降序;${td} 09:35涨跌幅资金流向大单净额;${td} 09:33涨跌幅资金流向大单净额;行业概念主板创业非ST;${bf}${b.name}`;
          try {
            const reqConfig = hexin_vJsRequests('stock', q);
            const res = S.useProxy ? await proxyRequest(reqConfig, 25000) : await axios(reqConfig);
            const rows = res && res.data && res.data.data && res.data.data.answer && res.data.data.answer[0] &&
              res.data.data.answer[0].txt && res.data.data.answer[0].txt[0] &&
              res.data.data.answer[0].txt[0].content && res.data.data.answer[0].txt[0].content.components &&
              res.data.data.answer[0].txt[0].content.components[0] &&
              res.data.data.answer[0].txt[0].content.components[0].data &&
              res.data.data.answer[0].txt[0].content.components[0].data.datas;
            if (Array.isArray(rows)) out.push(...rows);
            log(`  ${b.name}：返回 ${Array.isArray(rows) ? rows.length : 0} 行`);
          } catch (e) { log(`  ${b.name} 查询失败：${e.message}`); }
        }
        return out;
      }

      /** 读取计划 + 验证 */
      async function Submit() {
        if (S.isRequesting) return;
        Dates.setShareDate();
        const td = Dates.shareDate.td;
        S.isRequesting = true; S.error = ''; S.result = null; S.plan = null; S.planFileMissing = false; S.logLines = [];
        try {
          /* 1. 读计划：计划夜 = 所选日期的前一交易日；计划文件按「计划夜」命名
             （不能用计划指向的日期命名 —— 做计划时它是未来，不可知） */
          const srcDate = Dates.shareDate.pd1;
          if (!srcDate) { S.error = '无法确定前一交易日，请重新选择日期'; return; }
          const resp = await fetch(`/api/plan/${srcDate}`);
          if (!resp.ok) {
            S.planFileMissing = true;
            S.error = `未找到计划夜 ${srcDate} 的计划文件（data/plan/${srcDate}.json）。`
              + `请先在「盘前计划」页选择日期 ${srcDate} 生成并保存计划。`;
            return;
          }
          const plan = await resp.json();
          S.plan = plan;
          log(`已载入计划：计划夜 ${plan.sourceDate} → 计划指向 ${plan.planDate || '（做计划时未知，以实际交易日为准）'}，标的 ${plan.picks.length} 只`);

          /* 2. 拉当日 09:35 + 逐股 K 线 */
          const rows = await fetchToday(plan, td);
          const barsByCode = {};
          S.loadingKline = true;
          for (const p of plan.picks) {
            try { barsByCode[p.code] = await loadKline(p.code); } catch (e) { barsByCode[p.code] = []; }
          }
          S.loadingKline = false;

          /* 3. 验证 */
          const cfg = global.PlanCore.PLAN_CFG;
          const result = PlanVerify.verifyPlan(plan, rows, td, barsByCode, cfg);
          S.result = result;
          log(`验证完成：ok ${result.summary.counts.ok} / weak ${result.summary.counts.weak} / invalid ${result.summary.counts.invalid} / nodata ${result.summary.counts.nodata}`);
        } catch (e) {
          S.error = e.message;
          log('失败：' + e.message);
        } finally {
          S.isRequesting = false;
        }
      }

      onMounted(async () => {
        setInterval(Intervals.update, 1000);
        Intervals.update();
        try { S.useProxy = await initProxyMode(); } catch (e) { S.useProxy = false; }
        await Dates.init();
        Dates.setShareDate();
        Submit();
      });

      /* 个股走势弹窗（hover 股票名称），与 v9/index.html 同一接法；
         锚点日期取「验证日」，正好是看当日走势的场景 */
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

      return { Dates, S, Intervals, Submit, precentformater, formatNumber, showStockKline, hideStockKline };
    },
  };

  Vue.createApp(App).use(ElementPlus, { locale: ElementPlusLocaleZhCn }).mount('#app-verify');
})(typeof window !== 'undefined' ? window : globalThis);
