"use strict";
/**
 * 信号 → 次日开盘执行 → 当日收盘结算 的跟踪记录。
 * 用法: node market/feed/track.js --signal 20261204 --exec 20261207 [--codes 002642,000158,002104,301225] [--out data/tdx-feed/track.json]
 */
const fs = require("node:fs");
const path = require("node:path");
const ROOT = path.join(__dirname, "..", "..");
const FEED = path.join(ROOT, "data", "tdx-feed");
const arg = (n, d) => { const i = process.argv.indexOf(n); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : d; };
const SIGNAL = arg("--signal", "");
const EXEC = arg("--exec", "");
const CODES = arg("--codes", "");
const COST = 0.0015;

function load(date) { const p = path.join(FEED, "daily-" + date + ".json"); if (!fs.existsSync(p)) throw new Error("缺少 " + p); return JSON.parse(fs.readFileSync(p, "utf8")); }
function main() {
  const s = load(SIGNAL), e = load(EXEC);
  const scanP = path.join(FEED, "scan-" + SIGNAL + ".json");
  const scan = fs.existsSync(scanP) ? JSON.parse(fs.readFileSync(scanP, "utf8")) : { picks: [] };
  const codeList = CODES ? CODES.split(",").map((x) => x.trim()) : (scan.picks || []).map((p) => p.code);
  const rows = [];
  for (const code of codeList) {
    const a = s.codes[code], b = e.codes[code];
    if (!a || !b) continue;
    const meta = (scan.picks || []).find((p) => p.code === code) || {};
    const entry = b.open, exit = b.close;
    const gross = (exit / entry - 1) * 100;
    rows.push({
      code, name: meta.name || b.name || "", block: meta.block || "",
      tier: meta.tier || "", lowPos: !!meta.lowPos,
      signalClose: a.close, execOpen: entry, execClose: exit,
      gapPct: +((entry / a.close - 1) * 100).toFixed(2),
      grossPct: +gross.toFixed(2),
      netPct: +(gross - COST * 100).toFixed(2),
      closeToClose: +((exit / a.close - 1) * 100).toFixed(2),
    });
  }
  const avg = (k) => rows.length ? +(rows.reduce((x, r) => x + r[k], 0) / rows.length).toFixed(2) : 0;
  const low = rows.filter((r) => r.lowPos);
  const port = {
    n: rows.length, avgGross: avg("grossPct"), avgNet: avg("netPct"),
    winRate: rows.length ? +((rows.filter((r) => r.grossPct > 0).length / rows.length) * 100).toFixed(1) : 0,
    lowPos: low.length ? { n: low.length, avgGross: +(low.reduce((x, r) => x + r.grossPct, 0) / low.length).toFixed(2), avgNet: +(low.reduce((x, r) => x + r.netPct, 0) / low.length).toFixed(2) } : null,
  };
  console.log("signal", SIGNAL, "-> exec", EXEC, "| 4 只等权:", port.avgGross + "% (净" + port.avgNet + "%)", "胜率", port.winRate + "%");
  console.log("低位置组:", JSON.stringify(port.lowPos));
  for (const r of rows) console.log([r.code, r.name, r.block, r.tier, r.lowPos ? "低位" : "高位",
    "信号收" + r.signalClose, "执行开" + r.execOpen, "执行收" + r.execClose, "跳空" + r.gapPct + "%", "开盘→收盘" + r.grossPct + "%", "扣费" + r.netPct + "%"].join(" | "));
  const out = { updatedAt: new Date().toISOString(), records: [] };
  if (fs.existsSync(path.join(FEED, "track.json"))) { try { out.records = JSON.parse(fs.readFileSync(path.join(FEED, "track.json"), "utf8")).records || []; } catch (e) {} }
  out.records = out.records.filter((x) => !(x.signalDate === SIGNAL && x.execDate === EXEC));
  out.records.push({ signalDate: SIGNAL, execDate: EXEC, cost: COST, rows, portfolio: port });
  fs.writeFileSync(path.join(FEED, "track.json"), JSON.stringify(out, null, 2));
  console.log("saved", path.join(FEED, "track.json"));
}
main();

