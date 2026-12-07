"use strict";
/**
 * TDX-only 数据层：零 HTTP、零爬虫，全部走通达信 7709。
 *
 * 用法：
 *   node market/feed/tdx-feed.js daily  [--date 20261201] [--concurrency 10] [--top 20]
 *   node market/feed/tdx-feed.js sync   [--date 20261201] [--resume] [--limit N]
 *   node market/feed/tdx-feed.js minute [--date 20261201] [--limit N]
 *   node market/feed/tdx-feed.js scan   [--date 20261201] [--top 20] [--require-0935] [--min-boards N]
 *
 * 产物（data/tdx-feed/）：
 *   daily-<date>.json   全市场日线指标 + 最近 60 日 close/open/high 序列
 *   minute-<date>.json  全市场 1 分钟线（240 点）
 *   scan-<date>.json    市场概况 + 板块强度 + 个股候选
 */
const fs = require("node:fs");
const path = require("node:path");
const ROOT = path.join(__dirname, "..", "..");
const M = require(path.join(ROOT, "market", "src"));
const { TdxPool } = require("./lib/pool");
const { indicators, round, pct, limitPctOf, priceLimit, consecutiveLimitUps, minuteIndexToTime } = require("./lib/indicators");
const { loadBlocks, inferMarket, isA } = require("./lib/blocks");

const FEED_DIR = path.join(ROOT, "data", "tdx-feed");
const BLOCKS_FILE = path.join(ROOT, "data", "tdx-blocks.json");
const arg = (name, def) => { const i = process.argv.indexOf(name); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def; };
const has = (name) => process.argv.includes(name);
const DATE = arg("--date", "");
const LIMIT = Number(arg("--limit", "0"));
const CONC = Number(arg("--concurrency", "10"));
const TOP = Number(arg("--top", "20"));
const RESUME = has("--resume");
const REQUIRE_0935 = has("--require-0935");
const MIN_BOARDS = Number(arg("--min-boards", "0"));
const INCLUDE_WATCH = has("--include-watch");
const LOW_POS = has("--low-pos");
const DAILY_BARS = 260;
const KEEP = 60;


function universe() {
  const b = loadBlocks(BLOCKS_FILE);
  const all = new Map();
  for (const list of [b.industry, b.concept, b.style, b.index]) {
    for (const blk of list) for (const c of blk.members || []) if (isA(c) && inferMarket(c) !== null) all.set(c, true);
  }
  const st = new Set();
  for (const blk of b.concept) if (blk.name === "ST板块") for (const c of blk.members || []) st.add(c);
  return [...all.keys()].filter((c) => !st.has(c)).sort();
}


async function sync(opts) {
  const codes = universe();
  const list = LIMIT ? codes.slice(0, LIMIT) : codes;
  const stamp0 = DATE || new Date().toISOString().slice(0, 10).replace(/-/g, "");
  let prev = null;
  if (RESUME) {
    const p = path.join(FEED_DIR, "daily-" + stamp0 + ".json");
    if (fs.existsSync(p)) { prev = JSON.parse(fs.readFileSync(p, "utf8")); console.log("resume: 已有", Object.keys(prev.codes).length, "只"); }
  }
  const skip = prev ? new Set(Object.keys(prev.codes)) : new Set();
  const todo = list.filter((c) => !skip.has(c));
  console.log("universe:", list.length, "todo:", todo.length, "clients:", Math.min(CONC, 12));
  const pool = await new TdxPool(Math.min(CONC, 12)).connect();
  const t0 = Date.now();
  let done = 0;
  const results = await pool.run(todo, async (client, code) => {
    const market = inferMarket(code);
    const bars = await client.getSecurityBars(M.Kline.DAY, market, code, 0, DAILY_BARS);
    if (!bars || bars.length < 30) return null;
    const closes = bars.map((b) => b.close);
    const opens = bars.map((b) => b.open);
    const highs = bars.map((b) => b.high);
    const ind = indicators(closes);
    const n = bars.length;
    const prevClose = n >= 2 ? closes[n - 2] : null;
    const chg = prevClose ? pct(closes[n - 1], prevClose) : null;
    const limit = limitPctOf(code);
    const vol = bars[n - 1].vol;
    const vols = bars.slice(-6, -1).map((b) => b.vol);
    const vol5 = vols.length ? vols.reduce((a, b) => a + b, 0) / vols.length : vol;
    const high5 = n >= 6 ? Math.max(...highs.slice(-6, -1)) : Math.max(...highs);
    const boards = consecutiveLimitUps(closes, limit);
    done += 1;
    if (done % 500 === 0) console.log("daily", done + "/" + todo.length, ((Date.now() - t0) / 1000).toFixed(0) + "s");
    return {
      code, market, name: "",
      dates: bars.map((b) => b.date),
      closes60: closes.slice(-KEEP), opens60: opens.slice(-KEEP), highs60: highs.slice(-KEEP),
      close: ind.close, open: round(opens[n - 1], 2), prevClose: round(prevClose, 2), chg,
      gapPct: prevClose ? round((opens[n - 1] / prevClose - 1) * 100, 2) : null,
      vol, vol5: Math.round(vol5), volRatio: round(vol / (vol5 || 1), 2),
      high5: round(high5, 2), breakout5: closes[n - 1] >= high5,
      limitPct: limit, limitUp: chg !== null && chg >= limit - 0.35,
      boards, boardFirst: boards === 1,
      limitPrice: prevClose ? priceLimit(prevClose, limit) : null,
      ma5: ind.ma5, ma10: ind.ma10, ma21: ind.ma21, ma60: ind.ma60, ma5Prev: ind.ma5Prev,
      dif: ind.dif, dea: ind.dea, hist: ind.macdHist, difPrev: ind.difPrev, histPrev: ind.histPrev,
    };
  }, pool.clients.length);
  const ok = results.filter((r) => r && !r.__error);
  const ref = ok.reduce((a, b) => (b.dates && !a ? b : a), null);
  const actualDate = ref && Array.isArray(ref.dates) && ref.dates.length ? String(ref.dates[ref.dates.length - 1]).replace(/-/g, "") : null;
  const dates = prev && Array.isArray(prev.dates) && prev.dates.length
    ? prev.dates.slice(-KEEP)
    : (ref ? ref.dates.slice(-KEEP) : []);
  const byCode = prev ? Object.assign({}, prev.codes) : {};
  let added = 0;
  for (const r of ok) {
    const aligned = (series) => dates.map((d) => { const i = r.dates.indexOf(d); return i >= 0 ? series[i - (r.dates.length - series.length)] : null; });
    r.closes60 = aligned(r.closes60); r.opens60 = aligned(r.opens60); r.highs60 = aligned(r.highs60);
    delete r.dates;
    byCode[r.code] = r; added += 1;
  }
  const actual = actualDate;
  if (DATE && actual && DATE !== actual) console.warn("警告: --date " + DATE + " 与行情最后交易日 " + actual + " 不一致，按 " + actual + " 落盘");
  const stamp = actual || DATE || stamp0;
  const out = { date: stamp, generatedAt: new Date().toISOString(), source: "tdx-7709", count: Object.keys(byCode).length, dates, codes: byCode };
  fs.mkdirSync(FEED_DIR, { recursive: true });
  fs.writeFileSync(path.join(FEED_DIR, "daily-" + stamp + ".json"), JSON.stringify(out));
  await pool.close();
  console.log("daily saved", added, "new /", Object.keys(byCode).length, "total,", ((Date.now() - t0) / 1000).toFixed(1) + "s");
  return stamp;
}

async function syncMinute(date, codes, concurrency) {
  const hosts = M.tdxServers.localHosts();
  const t0 = Date.now();
  const out = {};
  let done = 0, idx = 0;
  console.log("minute:", codes.length, "codes,", concurrency, "workers");
  const worker = async () => {
    while (idx < codes.length) {
      const my = idx++;
      const code = codes[my];
      const market = inferMarket(code);
      const rotated = hosts.slice(my % hosts.length).concat(hosts.slice(0, my % hosts.length));
      // 服务器对同一连接上的第二个 history_minute_time 不再响应：每请求独立连接
      const client = new M.TdxClient({ requestTimeout: 10000, hosts: rotated });
      try {
        await client.connect();
        const m = await client.getHistoryMinuteTimeData(market, code, Number(date));
        const minPts = Number(process.env.MINUTE_MIN_POINTS || 60);
        if (m && m.length >= minPts) out[code] = m.map((p) => [round(p.price, 2), p.vol]);
      } catch (e) {
        /* 单只失败跳过 */
      } finally { try { await client.close(); } catch (e) {} }
      done += 1;
      if (done % 500 === 0) console.log("minute", done + "/" + codes.length, ((Date.now() - t0) / 1000).toFixed(0) + "s");
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, codes.length) }, worker));
  const data = { date, generatedAt: new Date().toISOString(), source: "tdx-7709", count: Object.keys(out).length, pointsPerDay: 240, codes: out };
  fs.writeFileSync(path.join(FEED_DIR, "minute-" + date + ".json"), JSON.stringify(data));
  console.log("minute saved", data.count, "codes,", ((Date.now() - t0) / 1000).toFixed(1) + "s");
}

async function syncNames() {
  const hosts = M.tdxServers.localHosts();
  const names = {};
  const t0 = Date.now();
  for (const market of [1, 0]) {
    for (let page = 0; page < 40; page += 1) {
      const client = new M.TdxClient({ requestTimeout: 12000, hosts });
      try {
        await client.connect();
        const list = await client.getSecurityList(market, page * 1000);
        for (const s of list) if (s && s.code && s.name && /^\d{6}$/.test(s.code)) names[s.code] = String(s.name).trim();
        if (!list || list.length < 1000) break;
      } finally { try { await client.close(); } catch (e) {} }
    }
  }
  const data = { generatedAt: new Date().toISOString(), source: "tdx-7709", count: Object.keys(names).length, names };
  fs.writeFileSync(path.join(FEED_DIR, "names.json"), JSON.stringify(data));
  console.log("names saved", data.count, "codes,", ((Date.now() - t0) / 1000).toFixed(1) + "s");
}

function loadNames() {
  const p = path.join(FEED_DIR, "names.json");
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")).names || {} : {};
}

function loadDaily(date) {
  const p = path.join(FEED_DIR, "daily-" + date + ".json");
  if (!fs.existsSync(p)) throw new Error("缺少日线缓存 " + p + "，先跑 sync");
  return JSON.parse(fs.readFileSync(p, "utf8"));
}
function loadMinute(date) {
  const p = path.join(FEED_DIR, "minute-" + date + ".json");
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : null;
}
function latestDailyDate() {
  const files = fs.readdirSync(FEED_DIR).filter((f) => /^daily-\d{8}\.json$/.test(f)).sort();
  if (!files.length) throw new Error("data/tdx-feed 下没有日线缓存");
  return files[files.length - 1].slice(6, 14);
}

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
  const ma21 = idx.slice(-21).reduce((a, b) => a + b, 0) / 21;
  const chg = (idx[n - 1] / idx[n - 2] - 1) * 100;
  const chg3 = (idx[n - 1] / idx[n - 4] - 1) * 100;
  const chg5 = (idx[n - 1] / idx[n - 6] - 1) * 100;
  const chg10 = (idx[n - 1] / idx[n - 11] - 1) * 100;
  const breadth = members.filter((c) => daily.codes[c].chg > 0).length / members.length * 100;
  const bands = { first: 0, second: 0, thirdPlus: 0 };
  for (const c of members) { const b = daily.codes[c].boards || 0; if (b === 1) bands.first += 1; else if (b === 2) bands.second += 1; else if (b >= 3) bands.thirdPlus += 1; }
  const limitUp = bands.first + bands.second + bands.thirdPlus;
  const volSum = members.reduce((a, c) => a + daily.codes[c].vol, 0);
  const vol5Sum = members.reduce((a, c) => a + daily.codes[c].vol5, 0);
  const cond = {
    aboveMA21: idx[n - 1] > ma21, maUp: ma5 > ma21, chg5Up: chg5 > 3,
    breadthOk: breadth >= 55, limitUpOk: limitUp >= 1, todayUp: chg > 0.3, sustained: chg3 > 0.5,
  };
  const score = Object.values(cond).filter(Boolean).length;
  return {
    name: block.name, code: block.code || null, type: block.type || null, n: members.length,
    score, scoreMax: 7, cond,
    idx: round(idx[n - 1], 2), chg: round(chg, 2), chg3: round(chg3, 2), chg5: round(chg5, 2), chg10: round(chg10, 2),
    ma5: round(ma5, 2), ma21: round(ma21, 2), breadth: round(breadth, 1), limitUp, bands,
    volRatio: round(volSum / (vol5Sum || 1), 2), members,
  };
}

function scan(dateArg) {
  const date = dateArg || DATE || latestDailyDate();
  const daily = loadDaily(date);
  const minute = loadMinute(date);
  const b = loadBlocks(BLOCKS_FILE);
  const names = loadNames();
  const blocks = [];
  for (const blk of b.concept) { const m = blockMetrics(blk, daily); if (m) { m.type = m.type || "概念"; blocks.push(m); } }
  for (const blk of b.industry) { const m = blockMetrics(blk, daily); if (m) { m.type = "行业"; blocks.push(m); } }
  blocks.sort((a, c) => c.chg5 - a.chg5);
  blocks.forEach((m, i) => { m.chg5Rank = i + 1; m.rps = round((1 - i / Math.max(1, blocks.length - 1)) * 100, 1); });

  for (const m of blocks) { m.strong = m.score >= 7; m.watch = !m.strong && m.score >= 5; }
  const strong = blocks.filter((m) => m.strong);
  const watch = blocks.filter((m) => m.watch);

  const codesAll = Object.keys(daily.codes);
  const market = {
    meanChg: round(codesAll.reduce((a, c) => a + (daily.codes[c].chg || 0), 0) / codesAll.length, 2),
    upRatio: round(codesAll.filter((c) => daily.codes[c].chg > 0).length / codesAll.length * 100, 1),
    limitUp: codesAll.filter((c) => daily.codes[c].limitUp).length,
    boards2: codesAll.filter((c) => daily.codes[c].boards === 2).length,
    boards3: codesAll.filter((c) => daily.codes[c].boards >= 3).length,
  };

  const picks = [];
  const watchPicks = [];
  const seen = new Set();
  for (const blk of strong.concat(watch)) {
    for (const code of blk.members) {
      if (seen.has(code)) continue;
      seen.add(code);
      const d = daily.codes[code];
      if (!d) continue;
      const pts = minute && minute.codes[code] ? minute.codes[code] : null;
      const prevClose = d.prevClose;
      const chg0935 = pts && prevClose ? pct(pts[4][0], prevClose) : null;
      const chg1000 = pts && prevClose ? pct(pts[29][0], prevClose) : null;
      let limitIdx = -1;
      if (pts && d.limitPrice) for (let i = 0; i < pts.length; i += 1) { if (pts[i][0] >= d.limitPrice - 0.001) { limitIdx = i; break; } }
      const limitTime = limitIdx >= 0 ? minuteIndexToTime(limitIdx) : null;
      const canBuy0935 = chg0935 !== null && d.limitPct !== null ? chg0935 < d.limitPct - 0.5 : null;
      const passTech = d.chg >= 3 && d.close >= d.ma5 && d.ma5 >= d.ma10 && d.hist > 0 && d.volRatio >= 1;
      if (!passTech) continue;
      if (d.boards < MIN_BOARDS) continue;
      if (REQUIRE_0935 && !(chg0935 !== null && chg0935 > 0 && canBuy0935 !== false)) continue;
      // 位置特征：距 MA60、前 20 日涨幅、近 10 日涨停数
      const cl = Array.isArray(d.closes60) ? d.closes60 : [];
      const lastI = cl.length - 1;
      const p20 = lastI >= 20 && cl[lastI - 20] > 0 ? (d.close / cl[lastI - 20] - 1) * 100 : null;
      const distMA60 = d.ma60 ? (d.close / d.ma60 - 1) * 100 : null;
      let lu10 = 0;
      for (let t2 = Math.max(1, lastI - 9); t2 <= lastI; t2 += 1) {
        const a = cl[t2 - 1], x = cl[t2];
        if (a > 0 && x > 0 && (x / a - 1) * 100 >= (d.limitPct || 10) - 0.35) lu10 += 1;
      }
      const lowPos = distMA60 !== null && p20 !== null ? (distMA60 < 30 && p20 < 40 && lu10 <= 2) : false;
      if (LOW_POS && !lowPos) continue;
      const sealed = d.limitUp || d.boards > 0;
      const tier = sealed ? "watch" : (d.chg > 7 ? "buy" : "buy_mid");
      const row = {
        code, name: names[code] || "", block: blk.name, blockType: blk.type, blockScore: blk.score, blockChg5: blk.chg5, rps: blk.rps,
        chg: d.chg, close: d.close, limitGap: round((d.limitPct || 0) - d.chg, 2), gapPct: d.gapPct, boards: d.boards, boardFirst: d.boardFirst,
        p20: p20 === null ? null : round(p20, 1), distMA60: distMA60 === null ? null : round(distMA60, 1), lu10, lowPos,
        limitUp: d.limitUp, limitTime, breakout5: !!d.breakout5, volRatio: d.volRatio, hist: d.hist,
        chg0935, chg1000, canBuy0935, tier,
      };
      if (sealed) watchPicks.push(row); else picks.push(row);
    }
  }
  // 回测结论：次日开盘买入时，只有「未封板 + 涨幅 7%~涨停」有正期望（avg +0.91%/1日）
  const tierRank = { buy: 0, buy_mid: 1, watch: 2 };
  const sorter = (a, c) => (tierRank[a.tier] - tierRank[c.tier]) || (c.blockScore - a.blockScore) || (c.chg - a.chg);
  picks.sort(sorter);
  watchPicks.sort((a, c) => (c.blockScore - a.blockScore) || (c.chg - a.chg));
  const outPicks = INCLUDE_WATCH ? picks.concat(watchPicks).sort(sorter) : picks;

  const out = { date, generatedAt: new Date().toISOString(), source: "tdx-7709", market, strong, watch, picks: outPicks.slice(0, TOP), watchPicks: INCLUDE_WATCH ? [] : watchPicks.slice(0, TOP) };
  fs.writeFileSync(path.join(FEED_DIR, "scan-" + date + ".json"), JSON.stringify(out, null, 2));

  console.log("=== " + date + " 市场 均涨" + market.meanChg + "% 上涨占比" + market.upRatio + "% 涨停" + market.limitUp + "（2板" + market.boards2 + " / 3板+" + market.boards3 + "）");
  console.log("板块 " + blocks.length + " 个：强 " + strong.length + " / 观察 " + watch.length);
  for (const s of strong.slice(0, TOP)) console.log(["[强]", s.name, s.score + "/7", "今" + s.chg + "%", "3日" + s.chg3 + "%", "5日" + s.chg5 + "%", "RPS" + s.rps, "广度" + s.breadth, "涨停梯队" + s.bands.first + "/" + s.bands.second + "/" + s.bands.thirdPlus].join(" "));
  for (const s of watch.slice(0, Math.min(TOP, 10))) console.log(["[看]", s.name, s.score + "/7", "今" + s.chg + "%", "5日" + s.chg5 + "%", "RPS" + s.rps, "广度" + s.breadth, "涨停" + s.limitUp].join(" "));
  console.log("可买候选 " + picks.length + " 只（近涨停 " + picks.filter((p) => p.tier === 'buy').length + " / 中阳 " + picks.filter((p) => p.tier === 'buy_mid').length + "），封板观察 " + watchPicks.length + " 只");
  console.log("可买候选（展示前 " + Math.min(TOP, outPicks.length) + "，次日开盘买入、1 日持有）");
  for (const p of out.picks) console.log([p.tier === "buy" ? "[可买]" : "[可买-中]", p.code, p.name || "-", p.block, "涨" + p.chg + "%", "距涨停" + p.limitGap + "%", "MA60偏离" + p.distMA60 + "%", "前20日" + p.p20 + "%", "10日板" + p.lu10, "量比" + p.volRatio, p.chg0935 === null ? "0935-" : "0935 " + p.chg0935 + "%"].join(" "));
  if (!INCLUDE_WATCH && out.watchPicks.length) { console.log("封板观察（次日开盘买不进/溢价高，仅跟踪）"); for (const p of out.watchPicks) console.log(["  [观察]", p.code, p.name || "-", p.block, "涨" + p.chg + "%", "板" + p.boards, p.limitTime ? "封" + p.limitTime : ""].join(" ")); }
}

(async () => {
  const cmd = process.argv[2];
  if (cmd === "sync") { const stamp = await sync(); if (has("--minute")) { const d = loadDaily(stamp); await syncMinute(stamp, Object.keys(d.codes), CONC); } }
  else if (cmd === "minute") { const date = DATE || latestDailyDate(); const d = loadDaily(date); let codes = Object.keys(d.codes); if (LIMIT) codes = codes.slice(0, LIMIT); await syncMinute(date, codes, CONC); }
  else if (cmd === "names") await syncNames();
  else if (cmd === "scan") scan();
  else if (cmd === "daily") {
    if (!fs.existsSync(path.join(FEED_DIR, "names.json"))) await syncNames();
    const stamp = await sync();
    const d = loadDaily(stamp);
    await syncMinute(stamp, Object.keys(d.codes), CONC);
    scan(stamp);
  } else { console.log("用法: daily | sync | minute | names | scan"); process.exit(1); }
})().catch((e) => { console.error("FAILED:", e.message, "\n", e.stack); process.exit(1); });

