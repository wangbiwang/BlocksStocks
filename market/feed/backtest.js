"use strict";
/**
 * TDX-only 策略回测：用日线历史（不含分钟）检验当前选股规则的前瞻收益。
 *
 * 用法：
 *   node market/feed/backtest.js [--days 100] [--concurrency 10]
 *
 * 逻辑：
 *   1) 全市场拉 260 根日线；
 *   2) 对每个交易日 t（最近 N 天）用 <=t 的数据算板块 7 项分与个股特征；
 *   3) 记录 t+1/t+3/t+5 的前瞻收益（次日收盘买入、收盘卖出），并计算超额；
 *   4) 对多个规则变体做筛选统计，输出 data/tdx-feed/backtest.json + 控制台表。
 */
const fs = require("node:fs");
const path = require("node:path");
const ROOT = path.join(__dirname, "..", "..");
const M = require(path.join(ROOT, "market", "src"));
const { TdxPool } = require("./lib/pool");
const { sma, macd, round, limitPctOf } = require("./lib/indicators");
const { loadBlocks, inferMarket, isA } = require("./lib/blocks");

const FEED_DIR = path.join(ROOT, "data", "tdx-feed");
const arg = (n, d) => { const i = process.argv.indexOf(n); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : d; };
const DAYS = Number(arg("--days", "100"));
const CONC = Number(arg("--concurrency", "10"));
const CODES = arg("--codes", "") ? arg("--codes", "").split(",").map((x) => x.trim()).filter(Boolean) : null;
const BARS = 260;

async function fetchAll() {
  const b = loadBlocks(path.join(ROOT, "data", "tdx-blocks.json"));
  const all = new Map();
  for (const list of [b.industry, b.concept, b.style, b.index]) for (const blk of list) for (const c of blk.members || []) if (isA(c) && inferMarket(c) !== null) all.set(c, true);
  const st = new Set();
  for (const blk of b.concept) if (blk.name === "ST板块") for (const c of blk.members || []) st.add(c);
  const codes = [...all.keys()].filter((c) => !st.has(c));
  console.log("codes", codes.length);
  const pool = await new TdxPool(Math.min(CONC, 12)).connect();
  const t0 = Date.now();
  const rows = await pool.run(codes, async (client, code) => {
    const bars = await client.getSecurityBars(M.Kline.DAY, inferMarket(code), code, 0, BARS);
    if (!bars || bars.length < 80) return null;
    return { code, bars };
  }, pool.clients.length);
  await pool.close();
  const ok = rows.filter((r) => r && r.bars);
  console.log("fetched", ok.length, "in", ((Date.now() - t0) / 1000).toFixed(1) + "s");
  return ok;
}

function buildMatrices(rows) {
  const dateSet = new Set();
  for (const r of rows) for (const b of r.bars) dateSet.add(b.date);
  const dates = [...dateSet].sort();
  const n = dates.length;
  const index = new Map(dates.map((d, i) => [d, i]));
  const codes = rows.map((r) => r.code);
  const close = new Float64Array(codes.length * n).fill(NaN);
  const open = new Float64Array(codes.length * n).fill(NaN);
  const vol = new Float64Array(codes.length * n).fill(NaN);
  rows.forEach((r, ci) => {
    for (const b of r.bars) {
      const g = index.get(b.date);
      close[ci * n + g] = b.close;
      open[ci * n + g] = b.open;
      vol[ci * n + g] = b.vol;
    }
  });
  return { dates, n, codes, close, open, vol, index, ci: new Map(codes.map((c, i) => [c, i])) };
}

function seriesAt(m, ci, g) {
  const n = m.n;
  const out = { close: [], open: [], vol: [] };
  for (let k = Math.max(0, g - 120); k <= g; k += 1) {
    out.close.push(m.close[ci * n + k]);
    out.open.push(m.open[ci * n + k]);
    out.vol.push(m.vol[ci * n + k]);
  }
  return out;
}

(async () => {
  const rows = await fetchAll();
  const m = buildMatrices(rows);
  const b = loadBlocks(path.join(ROOT, "data", "tdx-blocks.json"));
  const blocks = [...b.concept.map((x) => ({ ...x, type: "概念" })), ...b.industry.map((x) => ({ ...x, type: "行业" }))];

  // 1) 每只股票的特征序列（对齐全局日期）
  const feat = new Map();
  for (const r of rows) {
    const ci = m.ci.get(r.code);
    const own = r.bars.map((x) => x.close);
    const vols = r.bars.map((x) => x.vol);
    const gs = r.bars.map((x) => m.index.get(x.date));
    const S5 = sma(own, 5), S10 = sma(own, 10), S21 = sma(own, 21);
    const MACD = macd(own);
    const limit = limitPctOf(r.code);
    const chg = new Float64Array(m.n).fill(NaN);
    const ma5 = new Float64Array(m.n).fill(NaN), ma10 = new Float64Array(m.n).fill(NaN), ma21 = new Float64Array(m.n).fill(NaN);
    const hist = new Float64Array(m.n).fill(NaN);
    const volRatio = new Float64Array(m.n).fill(NaN);
    const boards = new Int16Array(m.n);
    for (let i = 0; i < r.bars.length; i += 1) {
      const g = gs[i];
      if (i > 0 && own[i - 1] > 0) chg[g] = (own[i] / own[i - 1] - 1) * 100;
      if (S5[i] !== null) ma5[g] = S5[i];
      if (S10[i] !== null) ma10[g] = S10[i];
      if (S21[i] !== null) ma21[g] = S21[i];
      if (MACD.hist[i] !== null) hist[g] = MACD.hist[i];
      if (i >= 5) {
        let sum = 0;
        for (let k = i - 5; k < i; k += 1) sum += vols[k];
        const avg = sum / 5;
        if (avg > 0) volRatio[g] = vols[i] / avg;
      }
      if (i > 0) {
        const up = (own[i] / own[i - 1] - 1) * 100 >= limit - 0.35;
        boards[g] = up ? (boards[gs[i - 1]] || 0) + 1 : 0;
      }
    }
    feat.set(r.code, { ci, chg, ma5, ma10, ma21, hist, volRatio, boards });
  }

  // 2) 板块指数（等权，因果）
  const blockIdx = new Map();
  for (const blk of blocks) {
    const members = (blk.members || []).filter((c) => feat.has(c));
    if (members.length < 5) continue;
    const idx = new Float64Array(m.n).fill(NaN);
    let cur = 100;
    for (let g = 0; g < m.n; g += 1) {
      const rets = [];
      for (const c of members) {
        const f = feat.get(c);
        const a = m.close[f.ci * m.n + g - 1], x = m.close[f.ci * m.n + g];
        if (g > 0 && a > 0 && x > 0) rets.push(x / a - 1);
      }
      if (g === 0) { idx[g] = 100; continue; }
      if (!rets.length) { idx[g] = idx[g - 1]; continue; }
      cur = idx[g - 1] * (1 + rets.reduce((p, q) => p + q, 0) / rets.length);
      idx[g] = cur;
    }
    blockIdx.set(blk.name, { blk, members, idx });
  }
  console.log("blocks", blockIdx.size);

  // 3) 逐日生成信号
  const startG = m.n - Math.min(DAYS, m.n - 10);
  let signals = [];
  const marketFwd = new Map();
  for (let g = startG; g < m.n - 5; g += 1) {
    // 市场前瞻（等权）
    const rets1 = [];
    for (const r of rows) {
      const ci = m.ci.get(r.code);
      const a = m.close[ci * m.n + g], x = m.close[ci * m.n + g + 1];
      if (a > 0 && x > 0) rets1.push(x / a - 1);
    }
    marketFwd.set(g, rets1.length ? rets1.reduce((p, q) => p + q, 0) / rets1.length : null);
    // 板块打分
    const scored = [];
    for (const { blk, members, idx } of blockIdx.values()) {
      if (g < 60 || !(idx[g] > 0)) continue;
      const ma5 = (idx[g] + idx[g - 1] + idx[g - 2] + idx[g - 3] + idx[g - 4]) / 5;
      const ma21 = idx.slice(g - 20, g + 1).reduce((a, x) => a + (Number.isFinite(x) ? x : 0), 0) / 21;
      const chg = (idx[g] / idx[g - 1] - 1) * 100;
      const chg3 = (idx[g] / idx[g - 3] - 1) * 100;
      const chg5 = (idx[g] / idx[g - 5] - 1) * 100;
      const ups = members.filter((c) => m.close[m.ci.get(c) * m.n + g] > m.close[m.ci.get(c) * m.n + g - 1]).length;
      const breadth = ups / members.length * 100;
      const lu = members.filter((c) => { const f = feat.get(c); const a = m.close[f.ci * m.n + g - 1], x = m.close[f.ci * m.n + g]; return a > 0 && x > 0 && (x / a - 1) * 100 >= limitPctOf(c) - 0.35; }).length;
      const cond = [idx[g] > ma21, ma5 > ma21, chg5 > 3, breadth >= 55, lu >= 1, chg > 0.3, chg3 > 0.5];
      scored.push({ blk, members, score: cond.filter(Boolean).length });
    }
    for (const s of scored) {
      if (s.score < 5) continue;
      for (const code of s.members) {
        const f = feat.get(code);
        const ci = f.ci;
        const c = m.close[ci * m.n + g], c1 = m.close[ci * m.n + g + 1], c3 = m.close[ci * m.n + g + 3], c5 = m.close[ci * m.n + g + 5];
        const o1 = m.open[ci * m.n + g + 1];
        const prev = m.close[ci * m.n + g - 1];
        if (!(c > 0 && prev > 0 && c1 > 0)) continue;
        const chg = (c / prev - 1) * 100;
        const vr = f.volRatio[g];
        const h = f.hist[g];
        const ma5v = f.ma5[g], ma10v = f.ma10[g];
        const bds = f.boards[g];
        const amount = c * m.vol[ci * m.n + g];
        if (!Number.isFinite(vr) || !Number.isFinite(h) || !Number.isFinite(ma5v)) continue;
        signals.push({
          d: m.dates[g], code, block: s.blk.name, blockType: s.blk.type, score: s.score,
          chg: round(chg, 2), limitGap: round(limitPctOf(code) - chg, 2), volRatio: round(vr, 2),
          p20: g >= 20 ? round((c / m.close[ci * m.n + g - 20] - 1) * 100, 1) : null,
          distMA60: g >= 59 ? round((c / (Array.from({ length: 60 }, (_, k) => m.close[ci * m.n + g - k]).reduce((a, x) => a + x, 0) / 60) - 1) * 100, 1) : null, hist: round(h, 3), boards: bds,
          amountYi: round(amount / 1e8, 2), maOk: c >= ma5v && ma5v >= ma10v,
          r1: round((c1 / c - 1) * 100, 2),
          r1open: o1 > 0 ? round((o1 / c - 1) * 100, 2) : null,
          oc1: o1 > 0 ? round((c1 / o1 - 1) * 100, 2) : null,
          oc3: o1 > 0 && c3 > 0 ? round((c3 / o1 - 1) * 100, 2) : null,
          oc5: o1 > 0 && c5 > 0 ? round((c5 / o1 - 1) * 100, 2) : null,
          r3: c3 > 0 ? round((c3 / c - 1) * 100, 2) : null,
          r5: c5 > 0 ? round((c5 / c - 1) * 100, 2) : null,
          mkt1: round((marketFwd.get(g) || 0) * 100, 3),
        });
      }
    }
  }
  {
    const seenKey = new Set();
    signals = signals.filter((x) => {
      const k = x.d + "|" + x.code;
      if (seenKey.has(k)) return false;
      seenKey.add(k);
      return true;
    });
  }
  console.log("signals", signals.length);

  // 4) 变体统计
  const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
  const clean = (arr) => arr.filter((x) => Number.isFinite(x));
  const stats = (rows2, label) => {
    const r1 = clean(rows2.map((x) => x.r1));
    const oc1 = clean(rows2.map((x) => x.oc1));
    const oc3 = clean(rows2.map((x) => x.oc3));
    const oc5 = clean(rows2.map((x) => x.oc5));
    const win = (a) => (a.length ? (a.filter((x) => x > 0).length / a.length) * 100 : null);
    return { label, n: rows2.length, win1: round(win(r1), 1), avg1: round(mean(r1), 2),
      winOC: round(win(oc1), 1), avgOC: round(mean(oc1), 2), avgOC3: round(mean(oc3), 2), avgOC5: round(mean(oc5), 2) };
  };
  const V = {
    A_current: (x) => x.score >= 5 && x.chg >= 3 && x.volRatio >= 1 && x.hist > 0 && x.maOk,
    B_liquidity: (x) => x.score >= 5 && x.chg >= 3 && x.volRatio >= 1 && x.hist > 0 && x.maOk && x.amountYi >= 1,
    C_firstBoard: (x) => x.score >= 5 && x.chg >= 3 && x.volRatio >= 1 && x.hist > 0 && x.maOk && x.boards >= 1,
    D_score6: (x) => x.score >= 6 && x.chg >= 3 && x.volRatio >= 1 && x.hist > 0 && x.maOk,
    E_chg5: (x) => x.score >= 5 && x.chg >= 5 && x.volRatio >= 1 && x.hist > 0 && x.maOk,
    F_combo: (x) => x.score >= 6 && x.chg >= 3 && x.volRatio >= 1.5 && x.hist > 0 && x.maOk && x.amountYi >= 1,
    G_board2: (x) => x.score >= 5 && x.chg >= 3 && x.volRatio >= 1 && x.hist > 0 && x.maOk && x.boards >= 2,
    H_strict: (x) => x.score >= 6 && x.chg >= 5 && x.volRatio >= 1.5 && x.hist > 0 && x.maOk && x.amountYi >= 1,
    I_board1: (x) => x.score >= 5 && x.boards === 1 && x.chg >= 3 && x.maOk,
    J_board2: (x) => x.score >= 5 && x.boards === 2 && x.chg >= 3 && x.maOk,
    K_board3: (x) => x.score >= 5 && x.boards >= 3 && x.chg >= 3 && x.maOk,
    L_board12_amount: (x) => x.score >= 5 && (x.boards === 1 || x.boards === 2) && x.chg >= 3 && x.maOk && x.amountYi >= 2,
    N_notLimit: (x) => x.score >= 5 && x.boards === 0 && x.chg >= 3 && x.maOk && x.volRatio >= 1,
    O_notLimit_amount: (x) => x.score >= 5 && x.boards === 0 && x.chg >= 3 && x.maOk && x.volRatio >= 1 && x.amountYi >= 1,
    P_chg3to7: (x) => x.score >= 5 && x.boards === 0 && x.chg >= 3 && x.chg <= 7 && x.maOk && x.volRatio >= 1,
    Q_chg7toLimit: (x) => x.score >= 5 && x.boards === 0 && x.chg > 7 && x.maOk && x.volRatio >= 1,
    R_nearLimit: (x) => x.score >= 5 && x.boards === 0 && x.limitGap <= 3 && x.maOk && x.volRatio >= 1,
    S_nearLimit_0935: (x) => x.score >= 5 && x.boards === 0 && x.limitGap <= 3 && x.maOk && x.volRatio >= 1,
    T_lowPos: (x) => x.score >= 5 && x.boards === 0 && x.chg > 7 && x.maOk && x.volRatio >= 1 && x.distMA60 !== null && x.distMA60 < 30 && x.p20 !== null && x.p20 < 40,
    U_highPos: (x) => x.score >= 5 && x.boards === 0 && x.chg > 7 && x.maOk && x.volRatio >= 1 && (x.distMA60 >= 30 || x.p20 >= 40)
  };
  const table = Object.entries(V).map(([k, fn]) => stats(signals.filter(fn), k));
  const base = stats(signals, "ALL(score>=5)");
  console.log("label n win1 avg1 winOC avgOC avgOC3 avgOC5");
  for (const r of [base, ...table]) console.log([r.label, r.n, r.win1, r.avg1, r.winOC, r.avgOC, r.avgOC3, r.avgOC5].join(" "));
  if (CODES) {
    const sel = signals.filter((x) => CODES.includes(x.code));
    console.log("--- 指定标的（1 日持有：次日开盘买入、次日收盘卖出）---");
    const per = [];
    for (const code of CODES) {
      const rows = sel.filter((x) => x.code === code && x.boards === 0 && x.chg > 7 && x.maOk && x.volRatio >= 1 && x.score >= 5);
      const st = stats(rows, code);
      per.push(st);
      console.log([st.label, "n=" + st.n, "winOC=" + st.winOC, "avgOC=" + st.avgOC, "avgOC3=" + st.avgOC3].join(" "));
      for (const r of rows.slice(-10)) console.log(["  ", r.d, "涨" + r.chg + "%", "距涨停" + r.limitGap + "%", "oc1=" + r.oc1 + "%", "r1=" + r.r1 + "%"].join(" "));
    }
    fs.writeFileSync(path.join(FEED_DIR, "backtest-codes.json"), JSON.stringify({ generatedAt: new Date().toISOString(), codes: CODES, stats: per, rows: sel }, null, 2));
    console.log("saved", path.join(FEED_DIR, "backtest-codes.json"));
  }
  fs.writeFileSync(path.join(FEED_DIR, "backtest.json"), JSON.stringify({ generatedAt: new Date().toISOString(), days: DAYS, base, table, sample: signals.slice(0, 200) }, null, 2));
  console.log("saved", path.join(FEED_DIR, "backtest.json"));
})().catch((e) => { console.error("FAILED:", e.message, e.stack); process.exit(1); });

