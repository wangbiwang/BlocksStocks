/**
 * V11 数据层 —— 日线 OHLCV 抓取（通达信 TDX 主源，腾讯 HTTP 回退）
 *
 * 数据源（环境变量 KLINE_SOURCE）：
 *   tdx     默认。走 market/src 的 TdxClient（TCP 7709，v6 握手），800 条/页自动翻页
 *   tencent 旧实现：proxy.finance.qq.com 前复权日线
 *
 * 口径：
 *   - 通达信返回的成交量单位是「股」，本脚本统一换算成「手」（/100 四舍五入），与旧腾讯口径一致
 *   - 腾讯源为前复权（qfq）；通达信该命令为不复权原始价，除权日附近两者会有差异（如需复权请用 getXdXrInfo 自行处理）
 *   - bar = [dateIdx, open, close, high, low, volume(手)]
 *
 * 环境变量：
 *   KCOUNT     每只股票抓取的交易日数（默认 820）
 *   KCONC      并发数（默认 8；TDX 会分摊到多台服务器）
 *   KLIMIT     只抓前 N 只（调试用，0=全部）
 *   KOUT       输出文件（默认 v11/data/kline-cache.json）
 *   KFALLBACK  TDX 失败时是否用腾讯补齐（默认 1）
 *   KTDX_HOSTS 指定通达信服务器 ip:port,ip:port
 *
 * 输出 v11/data/kline-cache.json
 *   { dates:[...按升序...], bars: { <code>: [[dateIdx,open,close,high,low,volume], ...] } }
 */
'use strict';
const fs = require('fs');
const path = require('path');
const https = require('https');

const PANEL = path.join(__dirname, 'stock-panel.json');
const OUT = process.env.KOUT ? path.resolve(process.env.KOUT) : path.join(__dirname, 'kline-cache.json');
const COUNT = Number(process.env.KCOUNT || 820);
const CONC = Number(process.env.KCONC || 8);
const LIMIT = Number(process.env.KLIMIT || 0);
const SOURCE = (process.env.KLINE_SOURCE || 'tdx').toLowerCase();
const FALLBACK = process.env.KFALLBACK !== '0';

const MARKET = { sh: 1, sz: 0, bj: 2 };
const PAGE = 800; // 通达信单次 K 线上限

function splitCode(code) {
  const prefix = (code.match(/^[a-z]+/) || [''])[0];
  return { prefix, bare: code.slice(prefix.length), market: MARKET[prefix] };
}

/* ---------------- 腾讯（旧实现，保留作回退/校验） ---------------- */
function fetchKlineTencent(code) {
  return new Promise((resolve) => {
    const url = `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get?_var=kline_dayqfq&param=${code},day,,,${COUNT},qfq`;
    const req = https.get(url, (r) => {
      let d = '';
      r.on('data', (c) => { d += c; });
      r.on('end', () => {
        try {
          const j = JSON.parse(d.replace(/^[^=]*=/, ''));
          const o = j?.data?.[code];
          resolve(o?.qfqday || o?.day || []);
        } catch (e) { resolve([]); }
      });
    });
    req.on('error', () => resolve([]));
    req.setTimeout(20000, () => { req.destroy(); resolve([]); });
  });
}

/* ---------------- 通达信 ---------------- */
function loadTdx() {
  const market = require(path.join(__dirname, '..', '..', 'market', 'src'));
  return market;
}

function makeTdxClients(api) {
  const hosts = (process.env.KTDX_HOSTS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => { const [host, port] = s.split(':'); return { host, port: port ? Number(port) : 7709 }; });
  // 未显式指定时，从本机 connect.cfg 取服务器，并按连接轮换起始节点，避免全部压在一台上
  let pool = hosts;
  if (!pool.length && api.tdxServers) {
    try { pool = api.tdxServers.localHosts().map((h) => ({ host: h.host, port: h.port })); } catch (e) { pool = []; }
  }
  const options = { requestTimeout: 12000, maxAttempts: 3 };
  return Array.from({ length: CONC }, (_, i) => {
    const rotated = pool.length ? pool.slice(i % pool.length).concat(pool.slice(0, i % pool.length)) : undefined;
    return new api.TdxClient(rotated ? { ...options, hosts: rotated } : options);
  });
}

/**
 * 指数/板块类代码：通达信的记录尾部多 4 字节（涨跌家数），必须用 index_bars 解析。
 * 88xxxx=板块指数，39xxxx=深证指数，999xxx / 沪市 000xxx=大盘指数。
 */
function isIndexCode(prefix, bare) {
  return (
    bare.startsWith('88') ||
    bare.startsWith('999') ||
    (prefix === 'sh' && bare.startsWith('000')) ||
    (prefix === 'sz' && bare.startsWith('39'))
  );
}

/** 把通达信 bar 转成 [YYYYMMDD, 开, 收, 高, 低, 量(手)]，并剔除异常行 */
function normalizeBars(bars) {
  const rows = [];
  for (const b of bars || []) {
    const d = String(b.date || '').replace(/-/g, '');
    const [o, c, h, l, v] = [b.open, b.close, b.high, b.low, b.vol];
    const ok = /^20\d{6}$/.test(d) && [o, c, h, l].every((x) => Number.isFinite(x) && x > 0) && Number.isFinite(v) && v >= 0;
    if (!ok) continue;
    rows.push([d, o, c, h, l, Math.round(v / 100)]); // 通达信成交量单位是股 → 手
  }
  return rows;
}

/** 分页取最近 COUNT 根日线（指数与个股用不同命令字） */
async function fetchBarsPages(client, api, market, bare, useIndex) {
  const call = (start, count) =>
    useIndex
      ? client.getIndexBars(api.Kline.DAY, market, bare, start, count)
      : client.getSecurityBars(api.Kline.DAY, market, bare, start, count);
  const collected = new Map();
  let start = 0;
  for (let page = 0; page < 4; page += 1) {
    const want = Math.min(PAGE, COUNT - collected.size);
    if (want <= 0) break;
    const rows = await call(start, want);
    if (!rows.length) break;
    for (const b of rows) if (b && b.date) collected.set(b.date, b);
    start += rows.length;
    // 服务器可能按更小的块返回（实测个别节点 800 只给 640），继续按偏移补页
    if (collected.size >= COUNT) break;
  }
  return [...collected.values()];
}

/**
 * 前复权：按除权除息事件把历史价格折算到「今天」的口径（与旧腾讯 qfq 一致）。
 * 单个事件因子 = (前收 - 每股分红 + 配股价 × 每股配股) / (前收 × (1 + 每股送转 + 每股配股))
 * 早于事件日的 K 线乘上该因子（多事件累乘）。
 */
function computeQfqFactors(rows, events) {
  const divs = (events || [])
    .filter((e) => e.category === 1 && (e.fenhong > 0 || e.songzhuangu > 0 || e.peigu > 0))
    .map((e) => ({ date: e.dateRaw, fenhong: e.fenhong || 0, peigujia: e.peigujia || 0, songzhuangu: e.songzhuangu || 0, peigu: e.peigu || 0 }))
    .sort((a, b) => (a.date < b.date ? -1 : 1));
  const factors = [];
  for (const div of divs) {
    // 取「事件日之前最近一根」的收盘价；rows 未排序，按 date 取最大
    let prev = null;
    for (const row of rows) {
      if (row[0] < div.date && (!prev || row[0] > prev[0])) prev = row;
    }
    const prevClose = prev ? prev[2] : 0;
    if (!prevClose) continue;
    const denom = prevClose * (1 + div.songzhuangu + div.peigu);
    const numer = prevClose - div.fenhong + div.peigujia * div.peigu;
    const factor = denom > 0 ? numer / denom : 1;
    if (Number.isFinite(factor) && factor > 0) factors.push({ date: div.date, factor });
  }
  return factors;
}

function adjustRows(rows, factors) {
  if (!factors.length) return rows;
  return rows.map((row) => {
    let f = 1;
    for (const ev of factors) if (ev.date > row[0]) f *= ev.factor;
    if (f === 1) return row;
    return [row[0], +(row[1] * f).toFixed(3), +(row[2] * f).toFixed(3), +(row[3] * f).toFixed(3), +(row[4] * f).toFixed(3), row[5]];
  });
}

/** 通达信抓取：先按代码类型选命令，解析异常时换另一类再试，最后交给主流程回退腾讯 */
async function fetchKlineTdx(client, api, code) {
  const { bare, market, prefix } = splitCode(code);
  if (market === undefined) return [];
  const preferIndex = isIndexCode(prefix, bare);
  const attempts = preferIndex ? [true, false] : [false, true];
  for (const useIndex of attempts) {
    try {
      const bars = await fetchBarsPages(client, api, market, bare, useIndex);
      const rows = normalizeBars(bars);
      if (!rows.length) continue;
      if (useIndex) return rows;                 // 指数无除权
      let events = [];
      try { events = await client.getXdXrInfo(market, bare); } catch (e) { events = []; }
      return adjustRows(rows, computeQfqFactors(rows, events));
    } catch (e) {
      /* 换另一种命令或回退腾讯 */
    }
  }
  return [];
}

/* ---------------- 主流程 ---------------- */
(async () => {
  const panel = JSON.parse(fs.readFileSync(PANEL, 'utf8'));
  let codes = Object.keys(panel.codes);
  if (LIMIT > 0) codes = codes.slice(0, LIMIT);

  let clients = [];
  let api = null;
  if (SOURCE === 'tdx') {
    api = loadTdx();
    clients = makeTdxClients(api);
    await Promise.all(clients.map((c) => c.connect()));
    console.log(`数据源: 通达信 TCP7709（${clients.length} 连接，目标 ${COUNT} 根/股）`);
  } else {
    console.log(`数据源: 腾讯 HTTP（目标 ${COUNT} 根/股）`);
  }

  const raw = {}; // code -> [[dateStr,o,c,h,l,vol], ...]
  let done = 0, fail = 0;
  const t0 = Date.now();
  let cursor = 0;

  const worker = async (clientOrNull, index) => {
    for (;;) {
      const i = cursor++;
      if (i >= codes.length) return;
      const code = codes[i];
      let rows = [];
      try {
        if (SOURCE === 'tdx') {
          rows = await fetchKlineTdx(clientOrNull, api, code);
          if (!rows.length && FALLBACK) rows = await fetchKlineTencent(code);
        } else {
          rows = await fetchKlineTencent(code);
        }
      } catch (e) {
        if (SOURCE === 'tdx' && FALLBACK) {
          try { rows = await fetchKlineTencent(code); } catch (e2) { rows = []; }
        }
      }
      if (!rows || !rows.length) { fail++; }
      else {
        raw[code] = rows.map((b) => [String(b[0]).replace(/-/g, ''), +b[1], +b[2], +b[3], +b[4], +(b[5] || 0)]);
        done++;
      }
      const processed = done + fail;
      if (processed % 200 === 0) {
        const el = (Date.now() - t0) / 1000;
        process.stdout.write(`  ${processed}/${codes.length} 成功 ${done} 失败 ${fail} ${(done / Math.max(el, 1)).toFixed(1)}/s\r`);
      }
    }
  };

  try {
    await Promise.all((SOURCE === 'tdx' ? clients : [null]).map((c, idx) => worker(c, idx)));
  } finally {
    for (const c of clients) { try { await c.close(); } catch (e) {} }
  }
  console.log(`\n抓取完成：成功 ${done} 失败 ${fail}`);

  /* 第一遍：收集全部日期 */
  const dateSet = new Set();
  for (const c of Object.keys(raw)) for (const b of raw[c]) dateSet.add(b[0]);
  const dates = [...dateSet].sort();
  const dIdx = new Map(dates.map((d, i) => [d, i]));
  console.log(`交易日 ${dates.length}  ${dates[0]} → ${dates[dates.length - 1]}`);

  /* 第二遍：写 bar（索引基于排序后的规范数组） */
  const bars = {};
  for (const c of Object.keys(raw)) {
    const arr = raw[c].slice().sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    bars[c] = arr.map((b) => [dIdx.get(b[0]), b[1], b[2], b[3], b[4], b[5]]);
  }
  fs.writeFileSync(OUT, JSON.stringify({ dates, bars }));

  /* 自检 1：bar 索引严格递增 */
  let bad = 0;
  for (const c of Object.keys(bars)) {
    const b = bars[c];
    for (let i = 1; i < b.length; i++) if (b[i][0] <= b[i - 1][0]) bad++;
  }
  console.log('索引非递增的相邻对数:', bad);

  /* 自检 2：与问财 09:35 涨幅交叉验证 */
  const sp = panel.codes;
  let checked = 0, viol = 0; const examples = [];
  for (const code of Object.keys(bars)) {
    const s = sp[code]; if (!s) continue;
    const bare = code.replace(/^(sh|sz|bj)/, '');
    const limit = /^(60|00)/.test(bare) ? 10 : 20;
    const bmap = new Map(bars[code].map((b, i) => [dates[b[0]], i]));
    for (const slot of Object.keys(s.series)) {
      if (!slot.endsWith(' 09:35')) continue;
      const v = s.series[slot]; if (v.chg == null) continue;
      const d = slot.slice(0, 8);
      const pos = bmap.get(d);
      if (pos === undefined) continue;
      checked++;
      if (Math.abs(v.chg) > limit + 0.6) {
        viol++;
        if (examples.length < 5) examples.push(`${code} ${d} 09:35涨幅=${v.chg.toFixed(2)}% 超出 ${limit}%`);
      }
    }
  }
  console.log(`交叉验证：检查 ${checked} 条 09:35 记录，超过涨跌停幅度 ${viol} 条 (${(viol / Math.max(checked, 1) * 100).toFixed(2)}%)`);
  examples.forEach((e) => console.log('  ✗', e));
  console.log('输出', OUT, (fs.statSync(OUT).size / 1048576).toFixed(1), 'MB');
})();
