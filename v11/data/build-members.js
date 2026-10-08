/**
 * V11 数据层 —— 从缓存目录结构还原「当日板块成员」
 *
 * 为什么不能用「所属概念」字段：该字段是缓存文件里累积的全期概念并集，
 * 把 2026 年的概念归属套到 2024 年就是未来函数。
 * 缓存目录 v8/cache/<date>/stock/<类型>-<板块名>/ 本身带日期，
 * 文件夹里的股票就是「当日该板块查询返回的成员」，天然无前视。
 *
 * 输出 v11/data/block-members.json
 *   { byDate: { <date>: { <blockName>: [code,...] } }, blockDates: { <blockName>: [date,...] } }
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..', 'v8', 'cache');
const PANEL = path.join(__dirname, 'block-panel.json');
const OUT = path.join(__dirname, 'block-members.json');

function loadRows(f) {
  try {
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    return j?._raw?.data?.answer?.[0]?.txt?.[0]?.content?.components?.[0]?.data?.datas || [];
  } catch (e) { return null; }
}
function normCode(c) {
  const s = String(c || '').trim();
  if (/^(sh|sz|bj)/i.test(s)) return s.toLowerCase();
  if (/^[68]/.test(s)) return 'sh' + s;
  if (/^[03]/.test(s)) return 'sz' + s;
  if (/^[49]/.test(s)) return 'bj' + s;
  return null;
}
/* 归一化板块名：去掉所有非字母数字中日韩字符，并小写 —— 以对齐被清洗过的文件夹名 */
function normName(s) { return String(s || '').replace(/[^0-9a-zA-Z\u4e00-\u9fff]/g, '').toLowerCase(); }

const panel = JSON.parse(fs.readFileSync(PANEL, 'utf8'));
const byNorm = new Map();
for (const b of Object.values(panel.blocks)) byNorm.set(normName(b.name), b.name);

const byDate = {};
const blockDates = {};
let folders = 0, unmatched = new Set(), rowsTotal = 0;

for (const dateDir of fs.readdirSync(ROOT)) {
  if (!/^\d{8}$/.test(dateDir)) continue;
  const stockDir = path.join(ROOT, dateDir, 'stock');
  if (!fs.existsSync(stockDir)) continue;
  for (const folder of fs.readdirSync(stockDir)) {
    const fp = path.join(stockDir, folder);
    if (!fs.statSync(fp).isDirectory()) continue;
    const dash = folder.indexOf('-');
    if (dash < 0) continue;
    const type = folder.slice(0, dash);
    if (type !== '行业' && type !== '概念') continue;
    const rawName = folder.slice(dash + 1);
    const key = normName(rawName);
    let name = byNorm.get(key);
    if (!name) {
      /* 文件夹名被截断到 30 字符时用前缀兜底 */
      for (const [nk, nm] of byNorm) {
        if (nk.startsWith(key) || key.startsWith(nk)) { name = nm; break; }
      }
    }
    if (!name) { unmatched.add(folder); continue; }
    folders++;
    const codes = new Set();
    for (const file of fs.readdirSync(fp)) {
      if (!file.endsWith('.json')) continue;
      const rows = loadRows(path.join(fp, file));
      if (!rows) continue;
      for (const r of rows) {
        const c = normCode(r['code'] || r['股票代码']);
        if (c) codes.add(c);
      }
      rowsTotal += rows.length;
    }
    if (!codes.size) continue;
    const d = byDate[dateDir] || (byDate[dateDir] = {});
    (d[name] || (d[name] = [])).push(...codes);
  }
}

/* 去重 + 记录每个板块出现的日期 */
for (const [d, mp] of Object.entries(byDate)) {
  for (const name of Object.keys(mp)) {
    mp[name] = [...new Set(mp[name])];
    (blockDates[name] || (blockDates[name] = [])).push(d);
  }
}
for (const n of Object.keys(blockDates)) blockDates[n].sort();

fs.writeFileSync(OUT, JSON.stringify({ byDate, blockDates }));
const dates = Object.keys(byDate).sort();
console.log('日期数', dates.length, dates[0], '→', dates[dates.length - 1]);
console.log('文件夹数', folders, '| 行数', rowsTotal, '| 无法匹配面板的文件夹', unmatched.size);
if (unmatched.size) console.log('  例:', [...unmatched].slice(0, 8).join(' , '));
const blockNames = Object.keys(blockDates);
console.log('涉及的板块数', blockNames.length);
const perDate = dates.map((d) => Object.keys(byDate[d]).length);
console.log('每日板块数 中位', perDate.slice().sort((a, b) => a - b)[Math.floor(perDate.length / 2)], 'max', Math.max(...perDate));
const memPer = dates.map((d) => Object.values(byDate[d]).reduce((a, b) => a + b.length, 0));
console.log('每日成员记录数 中位', memPer.slice().sort((a, b) => a - b)[Math.floor(memPer.length / 2)]);
console.log('输出', (fs.statSync(OUT).size / 1048576).toFixed(1), 'MB');
