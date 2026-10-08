/**
 * V11 板块层策略
 *
 * 与 V9（evaluateBlockStrongV9）的根本差别：
 *   V9 用「板块 09:35 涨幅全市场排名 ≤ 5」—— 瞬时热度。调研结论：A 股因 T+1
 *   存在强日内反转（清华五道口），瞬时涨幅排名本质上是最强的反转因子，
 *   所以它在 2024 有效（75%）、2026 失效（36%），符号会翻转。
 *   V11 改用多周期持续性：3 日 / 5 日累计涨幅分位 + 60 日 RPS + 量能占比抬升 + 广度。
 *   全部只用日线，不依赖盘中快照，因此可以在 658 个交易日上诚实回测。
 *
 * 反未来口径：所有"昨日及以前"的特征一律取 i-1 及更早；当日只用 09:35 及之前的快照。
 */
'use strict';

const WINDOWS = [3, 5, 60];

function buildBlockContext(panel) {
  const dates = panel.dates;
  const codes = Object.keys(panel.blocks).filter((c) => panel.blocks[c].name);
  const T = dates.length, N = codes.length;
  const dIdx = new Map(dates.map((d, i) => [d, i]));

  const F = () => { const a = new Float64Array(T * N); a.fill(NaN); return a; };
  const chg = F(), vol = F(), zt = F(), flow = F(), dde = F(), ma1 = F(), ma5 = F(), ma21 = F();
  const chg935 = F(), flow935 = F(), dde935 = F(), flow933 = F(), dde933 = F(), chg933 = F();
  const rank935 = new Int32Array(T * N).fill(-1);
  const rankBase935 = new Int32Array(T * N).fill(-1);

  for (let j = 0; j < N; j++) {
    const b = panel.blocks[codes[j]];
    for (const slot of Object.keys(b.series)) {
      const v = b.series[slot];
      if (/^\d{8}$/.test(slot)) {
        const i = dIdx.get(slot); if (i === undefined) continue;
        const o = i * N + j;
        if (v.chg != null) chg[o] = v.chg;
        if (v.vol != null) vol[o] = v.vol;
        if (v.zt != null) zt[o] = v.zt;
        if (v.flow != null) flow[o] = v.flow;
        if (v.dde != null) dde[o] = v.dde;
        /* 注意：面板里「收盘价:不复权」覆盖率仅约 2%，不可用；改用 1 日均线当现价。
           实测 close/ma1 比值中位 1.0000、p5~p95 = 0.970~1.019，等价可用。 */
        if (v.ma1 != null) ma1[o] = v.ma1;
        if (v.ma5 != null) ma5[o] = v.ma5;
        if (v.ma21 != null) ma21[o] = v.ma21;
        if (v.rank != null) rank935[o] = v.rank;
        if (v.rankBase != null) rankBase935[o] = v.rankBase;
      } else if (slot.endsWith(' 09:35') || slot.endsWith(' 09:33')) {
        const i = dIdx.get(slot.slice(0, 8)); if (i === undefined) continue;
        const o = i * N + j;
        const is35 = slot.endsWith(' 09:35');
        if (v.chg != null) (is35 ? chg935 : chg933)[o] = v.chg;
        if (v.flow != null) (is35 ? flow935 : flow933)[o] = v.flow;
        if (v.dde != null) (is35 ? dde935 : dde933)[o] = v.dde;
        if (is35 && v.rank != null) rank935[o] = v.rank;
        if (is35 && v.rankBase != null) rankBase935[o] = v.rankBase;
      }
    }
  }

  /* 每日板块成交量之和 → 用于计算「成交额占比」 */
  const volSum = new Float64Array(T).fill(0);
  for (let i = 0; i < T; i++) {
    let s = 0, c = 0;
    for (let j = 0; j < N; j++) { const v = vol[i * N + j]; if (Number.isFinite(v)) { s += v; c++; } }
    volSum[i] = c >= 20 ? s : 0;
  }

  return { dates, codes, T, N, dIdx, chg, vol, zt, flow, dde, ma1, ma5, ma21, chg935, chg933, flow935, dde935, flow933, dde933, rank935, rankBase935, volSum };
}

/** 截至 i-1 的 n 日累计涨幅（%）；任一交易日缺失则返回 NaN */
function cumRet(ctx, i, j, n) {
  const { chg, N } = ctx;
  if (i - n < 0) return NaN;
  let p = 1;
  for (let k = 1; k <= n; k++) {
    const v = chg[(i - k) * N + j];
    if (!Number.isFinite(v)) return NaN;
    p *= 1 + v / 100;
  }
  return (p - 1) * 100;
}

/** 每个元素在当日的分位（0 = 最强，1 = 最弱）；名次/样本数，同值同名次 */
function pctRank(vals) {
  const arr = [];
  for (let j = 0; j < vals.length; j++) if (Number.isFinite(vals[j])) arr.push({ j, v: vals[j] });
  arr.sort((a, b) => b.v - a.v);
  const out = new Float64Array(vals.length).fill(NaN);
  let i = 0;
  while (i < arr.length) {
    let k = i;
    while (k + 1 < arr.length && arr[k + 1].v === arr[i].v) k++;
    const pct = i / arr.length;
    for (let t = i; t <= k; t++) out[arr[t].j] = pct;
    i = k + 1;
  }
  return out;
}

/** 某交易日全部板块特征（严格只用 i-1 及以前 + 当日 09:35） */
function blockFeatures(ctx, i) {
  const { N } = ctx;
  const cum = {}, pct = {};
  for (const w of WINDOWS) {
    const v = new Float64Array(N).fill(NaN);
    for (let j = 0; j < N; j++) v[j] = cumRet(ctx, i, j, w);
    cum[w] = v; pct[w] = pctRank(v);
  }
  const share = new Float64Array(N).fill(NaN);
  const share5 = new Float64Array(N).fill(NaN);
  const share20 = new Float64Array(N).fill(NaN);
  for (let j = 0; j < N; j++) {
    let a = 0, ca = 0, b = 0, cb = 0;
    for (let k = 1; k <= 20; k++) {
      const idx = i - k; if (idx < 0) break;
      const vs = ctx.volSum[idx]; if (!(vs > 0)) continue;
      const v = ctx.vol[idx * N + j]; if (!Number.isFinite(v)) continue;
      const sh = v / vs;
      b += sh; cb++;
      if (k <= 5) { a += sh; ca++; }
    }
    share5[j] = ca >= 5 ? a / ca : NaN;
    share20[j] = cb >= 20 ? b / cb : NaN;
    share[j] = (Number.isFinite(share5[j]) && Number.isFinite(share20[j])) ? share5[j] - share20[j] : NaN;
  }
  return { cum, pct, share, share5, share20 };
}

/**
 * 板块层判定
 * v9 模式复刻 evaluateBlockStrongV9 的 6 条；v11 模式换成多周期持续性。
 */
function evaluateBlocks(ctx, i, cfg, feats) {
  const { N, ma1, ma5, ma21, chg, zt, dde, flow935, dde935, flow933, dde933, chg935, chg933, rank935, rankBase935 } = ctx;
  const f = feats || blockFeatures(ctx, i);
  const strong = new Map();
  const list = [];
  for (let j = 0; j < N; j++) {
    const o1 = (i - 1) * N + j, o2 = (i - 2) * N + j;
    const ch = {};

    /* --- 多周期持续性（V11 核心） --- */
    ch.persist3 = cfg.persist3Pct == null ? true : (Number.isFinite(f.pct[3][j]) && f.pct[3][j] <= cfg.persist3Pct);
    ch.persist5 = cfg.persist5Pct == null ? true : (Number.isFinite(f.pct[5][j]) && f.pct[5][j] <= cfg.persist5Pct);
    const rps = Number.isFinite(f.pct[60][j]) ? (1 - f.pct[60][j]) * 100 : NaN;
    ch.rps60 = cfg.rps60Min == null ? true : (Number.isFinite(rps) && rps >= cfg.rps60Min);

    /* --- 瞬时热度（V9 核心，V11 关闭）。支持绝对名次与分位两种口径 --- */
    const rk = rank935[i * N + j], rb = rankBase935[i * N + j];
    const rkPct = rk > 0 && rb > 0 ? rk / rb : NaN;
    if (!cfg.useInstantRank) ch.instantRank = true;
    else if (cfg.instantRankPctMax != null) ch.instantRank = Number.isFinite(rkPct) && rkPct <= cfg.instantRankPctMax;
    else ch.instantRank = rk > 0 && cfg.instantRankMax != null && rk <= cfg.instantRankMax;

    /* --- 趋势确认（i-1 口径：现价站上 21 日线，5 日线向上） --- */
    const c1 = ma1[o1], m1 = ma21[o1];
    ch.aboveMa21 = !cfg.requireAboveMa21 ? true : (Number.isFinite(c1) && Number.isFinite(m1) && c1 > m1);
    ch.ma5Up = !cfg.requireMa5Up ? true : (Number.isFinite(ma5[o1]) && Number.isFinite(ma5[o2]) && ma5[o1] > ma5[o2]);

    /* --- 量能 --- */
    ch.volShareUp = !cfg.volShareUp ? true : (Number.isFinite(f.share20[j]) ? f.share[j] > 0 : false);

    /* --- 近期强势 / 广度 --- */
    const pv = chg[o1];
    ch.prevUp = cfg.requirePrevUp === false ? true : (Number.isFinite(pv) && pv > 0);
    const z = zt[o1];
    ch.limitUp = !Number.isFinite(z) ? false : z >= (cfg.minLimitUp || 1);

    /* --- 资金 --- */
    ch.ddePositive = !cfg.requireDdePositive ? true : (dde[o1] > 0);
    if (cfg.requireIntradayFlowOk) {
      const f35 = flow935[i * N + j], n35 = dde935[i * N + j];
      const f33 = flow933[i * N + j], n33 = dde933[i * N + j];
      const c35 = chg935[i * N + j], c33 = chg933[i * N + j];
      const notBothNeg = Number.isFinite(f35) && Number.isFinite(n35) ? !(f35 < 0 && n35 < 0) : true;
      const weaken = (Number.isFinite(f35) && Number.isFinite(f33) && f35 < f33 ? 1 : 0)
        + (Number.isFinite(n35) && Number.isFinite(n33) && n35 < n33 ? 1 : 0)
        + (Number.isFinite(c35) && Number.isFinite(c33) && c35 < c33 ? 1 : 0);
      ch.flowOk = notBothNeg && weaken < 2;
    } else ch.flowOk = true;

    const required = Object.values(ch).every(Boolean);
    const rec = {
      j, code: ctx.codes[j], checks: ch, rps,
      rank935: rk > 0 ? rk : null, rankBase: rb > 0 ? rb : null,
      rankPct: rk > 0 && rb > 0 ? rk / rb : NaN,
      cum3: f.cum[3][j], cum5: f.cum[5][j], cum60: f.cum[60][j],
      ztPrev: Number.isFinite(z) ? z : null,
      share5: f.share5[j], share20: f.share20[j],
    };
    if (required) strong.set(j, rec);
    list.push(rec);
  }
  return { strong, nStrong: strong.size, list };
}

module.exports = { buildBlockContext, blockFeatures, evaluateBlocks, cumRet, pctRank, WINDOWS };
