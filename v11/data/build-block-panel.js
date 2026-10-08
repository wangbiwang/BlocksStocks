/**
 * V11 数据层 —— 从 v8/cache 重建「板块 × 交易日」面板（通用槽位解析版）
 *
 * 槽位（slot）有两种：
 *   "YYYYMMDD"         日线字段
 *   "YYYYMMDD HH:MM"   分时字段（09:33 / 09:35 等）
 *
 * 关键字段：
 *   日线  chg 指数涨跌幅 / vol 成交量 / zt 涨停家数 / close 收盘价 / flow 资金流向 / dde 大单净额
 *        ma1,ma5,ma10,ma21,ma60 均线 / dif,dea,macd
 *   分时  chg / rank("9/1339") / rankPos / rankBase / flow / dde
 *   区间  range = 区间涨跌幅:不复权[起-止]，挂在结束日
 *
 * 输出 v11/data/block-panel.json
 *   { dates:[...], blocks:{ <code>:{ code,name,type,series:{ <slot>:{...} } } } }
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..', 'v8', 'cache');
const OUT = path.join(__dirname, 'block-panel.json');

const D8 = '(\\d{8})';
const TM = '(\\d{8} \\d{2}:\\d{2})';
/* [正则, 槽位组号, 字段名] —— 按顺序匹配，命中即停 */
const RULES = [
  [new RegExp(`^指数@涨跌幅:前复权\\[${D8}\\]$`), 1, 'chg'],
  [new RegExp(`^指数@成交量\\[${D8}\\]$`), 1, 'vol'],
  [new RegExp(`^指数@涨停家数\\[${D8}\\]$`), 1, 'zt'],
  [new RegExp(`^指数@收盘价:不复权\\[${D8}\\]$`), 1, 'close'],
  [new RegExp(`^指数@资金流向\\[${D8}\\]$`), 1, 'flow'],
  [new RegExp(`^指数@dde大单净额\\[${D8}\\]$`), 1, 'dde'],
  [new RegExp(`^1日指数@均线\\[${D8}\\]$`), 1, 'ma1'],
  [new RegExp(`^5日指数@均线\\[${D8}\\]$`), 1, 'ma5'],
  [new RegExp(`^10日指数@均线\\[${D8}\\]$`), 1, 'ma10'],
  [new RegExp(`^21日指数@均线\\[${D8}\\]$`), 1, 'ma21'],
  [new RegExp(`^60日指数@均线\\[${D8}\\]$`), 1, 'ma60'],
  [new RegExp(`^指数@macd\\(diff值\\)\\[${D8}\\]$`), 1, 'dif'],
  [new RegExp(`^指数@macd\\(dea值\\)\\[${D8}\\]$`), 1, 'dea'],
  [new RegExp(`^指数@macd\\[${D8}\\]$`), 1, 'macd'],
  [new RegExp(`^指数@涨跌幅:前复权排名\\[${D8}\\]$`), 1, 'rank'],
  [new RegExp(`^指数@涨跌幅:前复权排名基数\\[${D8}\\]$`), 1, 'rankBase'],
  /* 分时（含 09:33 / 09:35） */
  [new RegExp(`^指数@分时涨跌幅:前复权\\[${TM}\\]$`), 1, 'chg'],
  [new RegExp(`^指数@分时涨跌幅:前复权排名\\[${TM}\\]$`), 1, 'rank'],
  [new RegExp(`^指数@分时涨跌幅:前复权排名名次\\[${TM}\\]$`), 1, 'rankPos'],
  [new RegExp(`^指数@分时涨跌幅:前复权排名基数\\[${TM}\\]$`), 1, 'rankBase'],
  [new RegExp(`^指数@分时资金流向\\[${TM}\\]$`), 1, 'flow'],
  [new RegExp(`^指数@分时dde大单净额\\[${TM}\\]$`), 1, 'dde'],
];
const RANGE_RE = new RegExp(`^指数@区间涨跌幅:不复权\\[${D8}-${D8}\\]$`);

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

const files = listFiles(ROOT, []);
const blocks = new Map();
let parsedFiles = 0, parsedRows = 0;

for (const f of files) {
  const rel = path.relative(ROOT, f).replace(/\\/g, '/');
  const seg = rel.split('/');
  if (seg.includes('stock')) continue;
  const typeGuess = seg.includes('概念') ? '概念' : seg.includes('行业') ? '行业' : null;
  const rows = loadRows(f);
  if (!rows || !rows.length) continue;
  parsedFiles++;
  for (const row of rows) {
    const code = row['指数代码'] || row['code'];
    if (!code) continue;
    parsedRows++;
    let b = blocks.get(code);
    if (!b) { b = { code: String(code), name: '', type: typeGuess, series: {} }; blocks.set(code, b); }
    if (row['指数简称']) b.name = row['指数简称'];
    if (!b.type) {
      if (row['指数@同花顺概念指数'] != null) b.type = '概念';
      else if (row['指数@所属同花顺行业级别'] != null) b.type = '行业';
    }
    for (const k of Object.keys(row)) {
      const mr = k.match(RANGE_RE);
      if (mr) {
        const v = num(row[k]);
        if (v !== null) (b.series[mr[2]] || (b.series[mr[2]] = {}))['range'] = v;
        continue;
      }
      for (const [re, gi, field] of RULES) {
        const m = k.match(re);
        if (!m) continue;
        const slot = m[gi];
        const raw = row[k];
        if (field === 'rank' || field === 'rankPos' || field === 'rankBase') {
          const mm = String(raw).match(/^(\d+)\s*\/\s*(\d+)$/);
          if (mm) {
            const t = b.series[slot] || (b.series[slot] = {});
            t.rank = +mm[1]; t.rankBase = +mm[2];
          } else {
            const v = num(raw);
            if (v !== null) (b.series[slot] || (b.series[slot] = {}))[field] = v;
          }
        } else {
          const v = num(raw);
          if (v !== null) (b.series[slot] || (b.series[slot] = {}))[field] = v;
        }
        break;
      }
    }
  }
}

const dateCount = new Map();
for (const b of blocks.values()) {
  const ds = new Set();
  for (const slot of Object.keys(b.series)) if (/^\d{8}$/.test(slot)) {
    if (b.series[slot].chg != null) ds.add(slot);
  }
  b._dates = [...ds].sort();
  for (const d of ds) dateCount.set(d, (dateCount.get(d) || 0) + 1);
}
const dates = [...dateCount.keys()].sort();
const out = { dates, blocks: {} };
for (const [code, b] of blocks) {
  if (!b.name || !b._dates.length) continue;
  delete b._dates;
  out.blocks[code] = b;
}
fs.writeFileSync(OUT, JSON.stringify(out));

console.log('解析文件', parsedFiles, '行', parsedRows, '| 板块', Object.keys(out.blocks).length, '| 交易日', dates.length, dates[0], '→', dates[dates.length - 1]);
const byType = {};
for (const b of Object.values(out.blocks)) byType[b.type || '?'] = (byType[b.type || '?'] || 0) + 1;
console.log('类型', JSON.stringify(byType));

/* 关键字段覆盖 */
let nChg = 0, nRank = 0, nZt = 0, nVol = 0, nMa = 0, nMacd = 0, nRank935 = 0, nRankDaily = 0, nIntra = 0;
for (const b of Object.values(out.blocks)) {
  for (const [slot, v] of Object.entries(b.series)) {
    const isDaily = /^\d{8}$/.test(slot);
    if (isDaily && v.chg != null) nChg++;
    if (isDaily && v.zt != null) nZt++;
    if (isDaily && v.vol != null) nVol++;
    if (isDaily && v.ma21 != null) nMa++;
    if (isDaily && v.macd != null) nMacd++;
    if (isDaily && v.rank != null) nRankDaily++;
    if (!isDaily) { nIntra++; if (slot.endsWith('09:35') && v.rank != null) nRank935++; }
    if (v.rank != null) nRank++;
  }
}
console.log(`字段覆盖: chg ${nChg} | vol ${nVol} | zt ${nZt} | ma21 ${nMa} | macd ${nMacd}`);
console.log(`          日线rank ${nRankDaily} | 任意rank ${nRank} | 分时槽位 ${nIntra} | 09:35板块排名 ${nRank935}`);
const sz = fs.statSync(OUT).size;
console.log('输出', (sz / 1048576).toFixed(1), 'MB');
