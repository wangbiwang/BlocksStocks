"use strict";
/**
 * TDX-only 数据层：零 HTTP、零爬虫，全部走通达信 7709。
 *
 * 用法：
 *   node market/feed/tdx-feed.js sync --date 20261201 [--minute] [--limit 300] [--concurrency 10]
 *   node market/feed/tdx-feed.js scan --date 20261201 [--top 30]
 *
 * 产物：
 *   data/tdx-feed/daily-<date>.json    全市场日线指标（含最近 60 日收盘序列）
 *   data/tdx-feed/minute-<date>.json   全市场 1 分钟线（240 点：09:31-11:30 / 13:01-15:00）
 *   data/tdx-feed/scan-<date>.json     板块强度 + 个股信号
 */
const fs = require("node:fs");
const path = require("node:path");
const ROOT = path.join(__dirname, "..", "..");
const M = require(path.join(ROOT, "market", "src"));
const { TdxPool } = require("./lib/pool");
const { indicators, round, pct } = require("./lib/indicators");
const { loadBlocks, inferMarket, isA } = require("./lib/blocks");

const FEED_DIR = path.join(ROOT, "data", "tdx-feed");
const BLOCKS_FILE = path.join(ROOT, "data", "tdx-blocks.json");
const arg = (name, def) => {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
};
const has = (name) => process.argv.includes(name);
const DATE = arg("--date", "");
const LIMIT = Number(arg("--limit", "0"));
const CONC = Number(arg("--concurrency", "10"));
const TOP = Number(arg("--top", "20"));
const DAILY_BARS = 260;
const KEEP = 60;

function universe() {
  const b = loadBlocks(BLOCKS_FILE);
  const all = new Map();
  for (const list of [b.industry, b.concept, b.style, b.index]) {
    for (const blk of list) for (const c of blk.members || []) {
      if (isA(c) && inferMarket(c) !== null) all.set(c, true);
    }
  }
  const st = new Set();
  for (const blk of b.concept) if (blk.name === "ST板块") for (const c of blk.members || []) st.add(c);
  return [...all.keys()].filter((c) => !st.has(c)).sort();
}

async function sync() {
  const codes = universe();
  const list = LIMIT ? codes.slice(0, LIMIT) : codes;
  console.log("universe:", list.length, "codes");
  const pool = await new TdxPool(Math.min(CONC, 12)).connect();
  console.log("clients:", pool.clients.length);
  const t0 = Date.now();
  let done = 0;
  const results = await pool.run(list, async (client, code) => {
    const market = inferMarket(code);
    const bars = await client.getSecurityBars(M.Kline.DAY, market, code, 0, DAILY_BARS);
    if (!bars || bars.length < 30) return null;
    const closes = bars.map((b) => b.close);
    const ind = indicators(closes);
    const n = bars.length;
    const chg = pct(closes[n - 1], closes[n - 2]);
    const vol = bars[n - 1].vol;
    const prev5 = closes.slice(-6, -1);
    const vols = bars.slice(-6, -1).map((b) => b.vol);
    const vol5 = vols.length ? vols.reduce((a, b) => a + b, 0) / vols.length : vol;
    const high5 = Math.max(...prev5);
    done += 1;
    if (done % 500 === 0) console.log("daily", done + "/" + list.length, ((Date.now() - t0) / 1000).toFixed(0) + "s");
    return {
      code, market, name: "",
      dates: bars.map((b) => b.date),
      closes60: bars.slice(-KEEP).map((b) => b.close),
      close: ind.close, chg, vol, vol5: Math.round(vol5), volRatio: round(vol / (vol5 || 1), 2),
      high5: round(high5, 2),
      ma5: ind.ma5, ma10: ind.ma10, ma21: ind.ma21, ma60: ind.ma60, ma5Prev: ind.ma5Prev,
      dif: ind.dif, dea: ind.dea, hist: ind.macdHist, difPrev: ind.difPrev, histPrev: ind.histPrev,
    };
  }, pool.clients.length);
  await pool.close();

  const ok = results.filter((r) => r && !r.__error);
  const ref = ok.reduce((a, b) => (b.dates && b.dates.length > (a ? a.dates.length : 0) ? b : a), null);
  const dates = ref ? ref.dates.slice(-KEEP) : [];
  const byCode = {};
  for (const r of ok) {
    const map = new Map(r.dates.map((d, i) => [d, r.closes60[i - Math.max(0, r.dates.length - KEEP)] ?? r.closes60[i]]));
    const aligned = dates.map((d) => (r.dates.includes(d) ? r.closes60[r.dates.indexOf(d) - (r.dates.length - r.closes60.length)] : null));
    delete r.dates;
    r.closes60 = aligned;
    byCode[r.code] = r;
  }
  fs.mkdirSync(FEED_DIR, { recursive: true });
  const stamp = DATE || (ref && ref.dates[ref.dates.length - 1]) || new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const out = { date: stamp, generatedAt: new Date().toISOString(), source: "tdx-7709", count: ok.length, dates, codes: byCode };
  fs.writeFileSync(path.join(FEED_DIR, "daily-" + stamp + ".json"), JSON.stringify(out));
  console.log("daily saved", ok.length, "codes,", ((Date.now() - t0) / 1000).toFixed(1) + "s");

  if (has("--minute")) {
    await syncMinute(stamp, ok.map((r) => r.code), pool.clients.length);
  }
}

async function syncMinute(date, codes, concurrency) {
  console.log("minute: codes", codes.length, "concurrency", concurrency);
  const hosts = M.tdxServers.localHosts();
  const t0 = Date.now();
  const out = {};
  let done = 0;
  let idx = 0;
  // 通达信服务器对同一连接上的第二个 history_minute_time 不再响应；
  // 每请求独立连接（握手上限几百毫秒），总耗时反而更低。
  const worker = async () => {
    while (idx < codes.length) {
      const my = idx++;
      const code = codes[my];
      const market = inferMarket(code);
      const rotated = hosts.slice(my % hosts.length).concat(hosts.slice(0, my % hosts.length));
      const client = new M.TdxClient({ requestTimeout: 10000, hosts: rotated });
      try {
        await client.connect();
        const m = await client.getHistoryMinuteTimeData(market, code, Number(date));
        if (m && m.length >= 60) out[code] = m.map((p) => [round(p.price, 2), p.vol]);
      } catch (e) {
        /* 单只失败跳过 */
      } finally {
        try { await client.close(); } catch (e) {}
      }
      done += 1;
      if (done % 200 === 0) console.log("minute", done + "/" + codes.length, ((Date.now() - t0) / 1000).toFixed(0) + "s");
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, codes.length) }, worker));
  const ok = Object.keys(out).length;
  const data = { date, generatedAt: new Date().toISOString(), source: "tdx-7709", count: ok, pointsPerDay: 240, codes: out };
  fs.writeFileSync(path.join(FEED_DIR, "minute-" + date + ".json"), JSON.stringify(data));
  console.log("minute saved", ok, "codes,", ((Date.now() - t0) / 1000).toFixed(1) + "s");
}

/** 09:35 = 第 5 个点（索引 4） */
function chg0935(pts, prevClose) {
  if (!pts || pts.length < 5 || !prevClose) return null;
  return pct(pts[4][0], prevClose);
}
const LIMIT_UP = (code) => (/^(30|68)/.test(code) ? 19.8 : 9.8);

function blockMetrics(block, daily) {
  const members = (block.members || []).filter((c) => daily.codes[c]);
  if (members.length < 5) return null;
  const dates = daily.dates;
  const idx = [];
  for (let t = 0; t < dates.length; t += 1) {
    const rets = [];
    for (const c of members) {
      const closes = daily.codes[c].closes60;
      const a = closes[t - 1], b = closes[t];
      if (a > 0 && b > 0) rets.push(b / a - 1);
    }
    const r = rets.length ? rets.reduce((x, y) => x + y, 0) / rets.length : 0;
    idx.push(t === 0 ? 100 : idx[t - 1] * (1 + r));
  }
  const n = idx.length;
  if (n < 25) return null;
  const ma5 = idx.slice(-5).reduce((a, b) => a + b, 0) / 5;
  const ma5Prev = idx.slice(-6, -1).reduce((a, b) => a + b, 0) / 5;
  const ma21 = idx.slice(-21).reduce((a, b) => a + b, 0) / 21;
  const chg5 = (idx[n - 1] / idx[n - 6] - 1) * 100;
  const today = (idx[n - 1] / idx[n - 2] - 1) * 100;
  const breadth = members.filter((c) => daily.codes[c].chg > 0).length / members.length * 100;
  const limitUp = members.filter((c) => daily.codes[c].chg >= LIMIT_UP(c)).length;
  const volSum = members.reduce((a, c) => a + daily.codes[c].vol, 0);
  const vol5Sum = members.reduce((a, c) => a + daily.codes[c].vol5, 0);
  const cond = {
    aboveMA21: idx[n - 1] > ma21, maUp: ma5 > ma21, chg5Up: chg5 > 3,
    breadthOk: breadth >= 55, limitUpOk: limitUp >= 1, todayUp: today > 0.3,
  };
  const score = Object.values(cond).filter(Boolean).length;
  return {
    name: block.name, code: block.code || null, type: block.type || null, n: members.length, score, cond,
    idx: round(idx[n - 1], 2), chg: round(today, 2), chg5: round(chg5, 2),
    ma5: round(ma5, 2), ma21: round(ma21, 2), breadth: round(breadth, 1), limitUp,
    volRatio: round(volSum / (vol5Sum || 1), 2),
    members,
  };
}

function loadDaily(date) {
  const p = path.join(FEED_DIR, "daily-" + date + ".json");
  if (!fs.existsSync(p)) throw new Error("缺少日线缓存 " + p + "，先跑 sync");
  return JSON.parse(fs.readFileSync(p, "utf8"));
}
function loadMinute(date) {
  const p = path.join(FEED_DIR, "minute-" + date + ".json");
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, "utf8"));
}

function scan() {
  const daily = loadDaily(DATE || fs.readdirSync(FEED_DIR).filter((f) => f.startsWith("daily-")).sort().pop().slice(6, 14));
  const minute = loadMinute(daily.date);
  const b = loadBlocks(BLOCKS_FILE);
  const blocks = [];
  for (const blk of b.concept) { const m = blockMetrics(blk, daily); if (m) blocks.push(m); }
  for (const blk of b.industry) { const m = blockMetrics(blk, daily); if (m) { m.type = m.type || "行业"; blocks.push(m); } }
  for (const m of blocks) { m.strong = m.score >= 6; m.watch = !m.strong && m.score >= 4; }
  const strong = blocks.filter((m) => m.strong).sort((a, b2) => b2.chg5 - a.chg5);
  const watch = blocks.filter((m) => m.watch).sort((a, b2) => b2.score - a.score || b2.chg5 - a.chg5);

  const picks = [];
  const seen = new Set();
  for (const blk of strong.concat(watch)) {
    for (const code of blk.members) {
      if (seen.has(code)) continue;
      seen.add(code);
      const d = daily.codes[code];
      if (!d) continue;
      const limit = LIMIT_UP(code);
      const canBuy0935 = minute && minute.codes[code] ? chg0935(minute.codes[code], d.close / (1 + d.chg / 100)) : null;
      const passTech = d.chg >= 3 && d.close >= d.ma5 && d.ma5 >= d.ma10 && d.hist > 0 && d.volRatio >= 1;
      if (!passTech) continue;
      picks.push({
        code, block: blk.name, blockChg5: blk.chg5, chg: d.chg, close: d.close,
        volRatio: d.volRatio, hist: d.hist, chg0935: canBuy0935,
        limitDistance: round((limit - d.chg) / limit * 100, 1),
      });
    }
  }
  picks.sort((a, x) => (x.blockChg5 - a.blockChg5) || (x.chg - a.chg));
  const stamp = daily.date;
  const out = { date: stamp, generatedAt: new Date().toISOString(), source: "tdx-7709", strong, watch, picks: picks.slice(0, TOP) };
  fs.writeFileSync(path.join(FEED_DIR, "scan-" + stamp + ".json"), JSON.stringify(out, null, 2));
  console.log("=== " + stamp + " 板块 " + blocks.length + " 个，强板块 " + strong.length + " 个 ===");
  for (const s of strong.slice(0, TOP)) console.log(["[强]", s.name, "5日" + s.chg5 + "%", "今" + s.chg + "%", "广度" + s.breadth, "涨停" + s.limitUp, "量比" + s.volRatio].join(" "));
  for (const s of watch.slice(0, TOP)) console.log(["[看]", s.name, s.score + "/6", "5日" + s.chg5 + "%", "今" + s.chg + "%", "广度" + s.breadth, "涨停" + s.limitUp].join(" "));
  console.log("=== 候选 " + picks.length + " 只，取前 " + Math.min(TOP, picks.length) + " ===");
  for (const p2 of out.picks) console.log([p2.code, p2.block, "涨" + p2.chg + "%", "量比" + p2.volRatio, p2.chg0935 === null ? "0935-" : "0935 " + p2.chg0935 + "%"].join(" "));
}

(async () => {
  const cmd = process.argv[2];
  if (cmd === "sync") await sync();
  else if (cmd === "minute") { const d = loadDaily(DATE); let codes = Object.keys(d.codes); if (LIMIT) codes = codes.slice(0, LIMIT); await syncMinute(d.date, codes, CONC); }
  else if (cmd === "scan") scan();
  else { console.log("用法: sync | scan"); process.exit(1); }
})().catch((e) => { console.error("FAILED:", e.message); process.exit(1); });

