/* 缓存字段普查：统计 v8/cache 里板块层 / 个股层所有字段名与出现频次 */
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..', '..', 'v8', 'cache');

function loadRows(f) {
  try {
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    return j?._raw?.data?.answer?.[0]?.txt?.[0]?.content?.components?.[0]?.data?.datas || [];
  } catch (e) { return null; }
}
function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
  }
}
const files = [];
(function collect(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) collect(p);
    else if (e.name.endsWith('.json')) {
      const rel = p.slice(ROOT.length + 1).replace(/\\/g, '/');
      const seg = rel.split('/');
      const kind = seg.includes('stock') ? 'stock' : 'block';
      files.push({ rel, kind });
    }
  }
})(ROOT);

const blockField = new Map(), stockField = new Map();
const blockDates = new Map(), stockDates = new Map();
let parsed = 0;
for (const f of files) {
  const arr = loadRows(path.join(ROOT, f.rel));
  if (!arr || !arr.length) continue;
  parsed++;
  const m = f.kind === 'stock' ? stockField : blockField;
  const dm = f.kind === 'stock' ? stockDates : blockDates;
  for (const row of arr) {
    for (const k of Object.keys(row)) {
      const base = k.replace(/\[\d{8}( \d{2}:\d{2})?\]/g, '[DATE]').replace(/\[\d{8}-\d{8}\]/g, '[RANGE]');
      m.set(base, (m.get(base) || 0) + 1);
      const d = k.match(/\[(\d{8})/);
      if (d) dm.set(d[1], (dm.get(d[1]) || 0) + 1);
    }
  }
}
function dump(title, map, top) {
  const sorted = [...map.entries()].sort((a, b) => b[1] - a[1]);
  console.log(`\n===== ${title}（共 ${sorted.length} 个去重字段）=====`);
  sorted.slice(0, top).forEach(([k, v]) => console.log(String(v).padStart(8), k));
}
const isRaw = process.argv.includes('--raw');
dump('板块层字段', blockField, isRaw ? 999 : 40);
dump('个股层字段', stockField, isRaw ? 999 : 40);
console.log('\n文件总数', files.length, '解析成功', parsed);
console.log('板块层日期键', blockDates.size, [...blockDates.keys()].sort().slice(0, 3).join(','), '...', [...blockDates.keys()].sort().slice(-3).join(','));
console.log('个股层日期键', stockDates.size, [...stockDates.keys()].sort().slice(0, 3).join(','), '...', [...stockDates.keys()].sort().slice(-3).join(','));
