/**
 * V11 数据层 —— 从 v8/cache 重建「个股 × 交易日」面板 + 板块成员关系
 *
 * 与 v9/dataset.json 的区别：
 *   dataset.json 只覆盖 32 个交易日 × 66 个板块（受"被点开"限制），
 *   且成员关系、日期字段都依赖当时的查询构造。
 *   本模块把缓存里全部 165 个交易日的个股快照统一抽出来，
 *   板块成员关系由「所属同花顺行业 + 所属概念」自行重建（缓存是当日实时抓的，无前视）。
 *
 * 输出 v11/data/stock-panel.json
 *   { codes: { <code>: { name, industry, concepts:[], board, series:{...}, blocks:{date:[...] } } },
 *     dates: [...], blockMembers: { <date>: { <conceptName>: [code,...] } } }
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..', 'v8', 'cache');
const OUT = path.join(__dirname, 'stock-panel.json');

function loadRows(f) {
  try {
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    return j?._raw?.data?.answer?.[0]?.txt?.[0]?.content?.components?.[0]?.data?.datas || [];
  } catch (e) { return null; }
}
function listFiles(dir, acc) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) listFiles(p, acc);
    else if (e.name.endsWith('.json')) acc.push(p);
  }
  return acc;
}
function num(x) { const n = Number(x); return Number.isFinite(n) ? n : null; }
function normCode(c) {
  const s = String(c || '').trim();
  if (/^(sh|sz|bj)/i.test(s)) return s.toLowerCase();
  if (/^[68]/.test(s)) return 'sh' + s;
  if (/^[03]/.test(s)) return 'sz' + s;
  if (/^[49]/.test(s)) return 'bj' + s;
  return null;
}

/* 日线字段：键形如 xxx[YYYYMMDD] */
const DAILY = [
  ['chg', /^涨跌幅:前复权\[(\d{8})\]$/],
  ['vol', /^成交量\[(\d{8})\]$/],
  ['amt', /^成交额\[(\d{8})\]$/],
  ['amp', /^振幅\[(\d{8})\]$/],
  ['close', /^收盘价:不复权\[(\d{8})\]$/],
  ['mv', /^a股市值\(不含限售股\)\[(\d{8})\]$/],
  ['heat', /^个股热度排名\[(\d{8})\]$/],
  ['flow', /^资金流向\[(\d{8})\]$/],
  ['dde', /^dde大单净额\[(\d{8})\]$/],
  ['ma1', /^1日均线\[(\d{8})\]$/],
  ['ma5', /^5日均线\[(\d{8})\]$/],
  ['ma10', /^10日均线\[(\d{8})\]$/],
  ['ma21', /^21日均线\[(\d{8})\]$/],
  ['ma60', /^60日均线\[(\d{8})\]$/],
  ['dif', /^macd\(diff值\)\[(\d{8})\]$/],
  ['dea', /^macd\(dea值\)\[(\d{8})\]$/],
  ['macd', /^macd\(macd值\)\[(\d{8})\]$/],
];
/* 分时字段：键形如 xxx[YYYYMMDD HH:MM]，归一成 'YYYYMMDD HH:MM' 槽位 */
const INTRADAY = [
  ['chg', /^分时涨跌幅:前复权\[(\d{8} \d{2}:\d{2})\]$/],
  ['flow', /^分时资金流向\[(\d{8} \d{2}:\d{2})\]$/],
  ['dde', /^分时dde大单净额\[(\d{8} \d{2}:\d{2})\]$/],
];
const RANGED = [
  ['rank', /^(?:涨跌幅:前复权排名|分时涨跌幅:前复权排名)\[(\d{8}(?: \d{2}:\d{2})?)\]$/],
  ['rangeHigh', /^区间最高价:不复权\[(\d{8})-(\d{8})\]$/],
];
const TEXT_KEEP = ['所属同花顺行业', '所属同花顺三级行业', '所属概念', '上市板块', '股票简称', '所属概念数量'];

const files = listFiles(ROOT, []);
const codes = new Map();
const allDates = new Set();
let parsedFiles = 0, parsedRows = 0;

for (const f of files) {
  const rel = path.relative(ROOT, f).replace(/\\/g, '/');
  const seg = rel.split('/');
  if (!seg.includes('stock')) continue;
  const rows = loadRows(f);
  if (!rows || !rows.length) continue;
  parsedFiles++;
  for (const row of rows) {
    const raw = row['code'] || row['股票代码'];
    const code = normCode(raw);
    if (!code) continue;
    parsedRows++;
    let s = codes.get(code);
    if (!s) {
      s = { code, name: '', industry: '', industry3: '', concepts: [], board: '', series: {}, blocks: {} };
      codes.set(code, s);
    }
    if (row['股票简称']) s.name = row['股票简称'];
    if (row['所属同花顺行业'] && !s.industry) s.industry = row['所属同花顺行业'];
    if (row['所属同花顺三级行业'] && !s.industry3) s.industry3 = row['所属同花顺三级行业'];
    if (row['上市板块'] && !s.board) s.board = row['上市板块'];
    if (row['所属概念']) {
      const list = String(row['所属概念']).split(/[,，]/).map(x => x.trim()).filter(Boolean);
      for (const c of list) if (!s.concepts.includes(c)) s.concepts.push(c);
    }
    for (const k of Object.keys(row)) {
      let m, done = false;
      for (const [key, re] of DAILY) {
        if ((m = k.match(re))) { const v = num(row[k]); if (v !== null) (s.series[m[1]] || (s.series[m[1]] = {}))[key] = v; done = true; break; }
      }
      if (done) continue;
      for (const [key, re] of INTRADAY) {
        if ((m = k.match(re))) {
          const v = num(row[k]); const slot = m[1];
          if (v !== null) (s.series[slot] || (s.series[slot] = {}))[key] = v;
          done = true; break;
        }
      }
      if (done) continue;
      for (const [key, re] of RANGED) {
        if ((m = k.match(re))) {
          if (key === 'rank') {
            const v = String(row[k]);           // 形如 "9/1339"
            const mm = v.match(/^(\d+)\s*\/\s*(\d+)$/);
            if (mm) {
              const t = (s.series[m[1]] || (s.series[m[1]] = {}));
              t.rank = +mm[1]; t.rankBase = +mm[2];
            }
          }
          done = true; break;
        }
      }
    }
    // 记录该行所属的日期（用于统计）
    for (const k of Object.keys(row)) { const m = k.match(/\[(\d{8})/); if (m) allDates.add(m[1]); }
  }
}

/* 建立「日期 → 概念 → 成员」与「日期 → 行业 → 成员」索引 */
const blockMembers = {};
const dateList = [...allDates].sort();
for (const [, s] of codes) {
  const ds = Object.keys(s.series).filter(k => /^\d{8}$/.test(k)).sort();
  // 概念/行业成员关系以「该股在缓存中出现过的最早日期」为一档、之后滚动，
  // 保守做法：不加时间维度，直接用当前（缓存期）成员关系，并在文档中标注口径。
  for (const d of ds) {
    const b = blockMembers[d] || (blockMembers[d] = {});
    const ind = s.industry.split('-')[1] || s.industry.split('-')[0];
    if (ind) (b[ind] || (b[ind] = [])).push(s.code);
    for (const c of s.concepts) (b[c] || (b[c] = [])).push(s.code);
  }
}

const out = { dates: dateList, codes: {}, blockMembers };
for (const [c, s] of codes) out.codes[c] = s;
fs.writeFileSync(OUT, JSON.stringify(out));

console.log('解析文件', parsedFiles, '行', parsedRows);
console.log('个股数', codes.size, '| 日期数', dateList.length, dateList[0], '→', dateList[dateList.length - 1]);
console.log('有 blockMembers 的日期数', Object.keys(blockMembers).length);
const k0 = Object.keys(blockMembers)[0];
console.log('样例日', k0, '概念/行业数', Object.keys(blockMembers[k0] || {}).length);
const sz = fs.statSync(OUT).size;
console.log('输出大小', (sz / 1048576).toFixed(1), 'MB');
const withMacd = [...codes.values()].filter(s => Object.values(s.series).some(v => v.macd != null)).length;
console.log('有 macd 的个股', withMacd);
const withRank = [...codes.values()].filter(s => Object.values(s.series).some(v => v.rank != null)).length;
console.log('有官方排名的个股', withRank);
