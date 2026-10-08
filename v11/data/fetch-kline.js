/**
 * V11 数据层 —— 腾讯日线 OHLCV 抓取（含 open，用于真实「次日开盘卖」口径）
 *
 * ⚠ 修复记录（2026-09-15）：初版先给日期分配索引、最后再 sort 日期数组，
 *   但忘了把 remap 应用到 bar 索引 → 全部 K 线日期错位，
 *   表现为「前收 28.54 而 09:35 涨 16.58%」这种不可能的记录。
 *   现改为两遍：先收集全部日期字符串 → 排序建立规范索引 → 再写 bar。
 *
 * 输出 v11/data/kline-cache.json
 *   { dates:[...按升序...], bars: { <code>: [[dateIdx,open,close,high,low], ...] } }
 */
'use strict';
const fs = require('fs');
const path = require('path');
const https = require('https');

const PANEL = path.join(__dirname, 'stock-panel.json');
const OUT = path.join(__dirname, 'kline-cache.json');
const COUNT = Number(process.env.KCOUNT || 820);
const CONC = Number(process.env.KCONC || 10);

function fetchKline(code) {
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

(async () => {
  const panel = JSON.parse(fs.readFileSync(PANEL, 'utf8'));
  const codes = Object.keys(panel.codes);
  const raw = {};                       // code -> [[dateStr,o,c,h,l], ...]
  let done = 0, fail = 0;
  const t0 = Date.now();
  for (let i = 0; i < codes.length; i += CONC) {
    const batch = codes.slice(i, i + CONC);
    const res = await Promise.all(batch.map(fetchKline));
    for (let k = 0; k < batch.length; k++) {
      const arr = res[k];
      if (!arr || !arr.length) { fail++; continue; }
      raw[batch[k]] = arr.map((b) => [String(b[0]).replace(/-/g, ''), +b[1], +b[2], +b[3], +b[4], +b[5]]);
      done++;
    }
    if ((i / CONC) % 20 === 0) {
      const el = (Date.now() - t0) / 1000;
      process.stdout.write(`  ${i + CONC}/${codes.length} 成功 ${done} 失败 ${fail} ${(done / Math.max(el, 1)).toFixed(0)}/s\r`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  console.log(`\n抓取完成：成功 ${done} 失败 ${fail}`);

  /* 第一遍：收集全部日期 */
  const dateSet = new Set();
  for (const c of Object.keys(raw)) for (const b of raw[c]) dateSet.add(b[0]);
  const dates = [...dateSet].sort();
  const dIdx = new Map(dates.map((d, i) => [d, i]));
  console.log(`交易日 ${dates.length}  ${dates[0]} → ${dates[dates.length - 1]}`);

  /* 第二遍：写 bar（索引已经基于排序后的规范数组）
     bar = [dateIdx, open, close, high, low, volume(手)]
     第 6 位是成交量，2026-09-20 补齐——检验「缩量/放量」类观点必须要有量。 */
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

  /* 自检 2：与 问财 的 09:35 涨幅交叉验证（|涨幅| 不应超过涨停幅度） */
  const stockPanel = panel;
  const sp = stockPanel.codes;
  let checked = 0, viol = 0; const examples = [];
  for (const code of Object.keys(bars)) {
    const s = sp[code]; if (!s) continue;
    const raw2 = code.replace(/^(sh|sz|bj)/, '');
    const limit = /^(60|00)/.test(raw2) ? 10 : 20;
    const bmap = new Map(bars[code].map((b, i) => [dates[b[0]], i]));
    for (const slot of Object.keys(s.series)) {
      if (!slot.endsWith(' 09:35')) continue;
      const v = s.series[slot]; if (v.chg == null) continue;
      const d = slot.slice(0, 8);
      let pos = bmap.get(d);
      if (pos === undefined) continue;              // 该股当日无 K 线（停牌）
      checked++;
      if (Math.abs(v.chg) > limit + 0.6) {
        viol++;
        if (examples.length < 5) examples.push(`${code} ${d} 09:35涨幅=${v.chg.toFixed(2)}% 超出 ${limit}%`);
      }
    }
  }
  console.log(`交叉验证：检查 ${checked} 条 09:35 记录，超过涨跌停幅度 ${viol} 条 (${(viol / Math.max(checked, 1) * 100).toFixed(2)}%)`);
  examples.forEach((e) => console.log('  ✗', e));
  console.log('输出', (fs.statSync(OUT).size / 1048576).toFixed(1), 'MB');
})();
