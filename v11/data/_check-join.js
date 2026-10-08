/* 检查 dataset.json 的板块名能否与 block-panel.json join */
'use strict';
const fs = require('fs');
const path = require('path');
const DS = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'v9', 'dataset.json'), 'utf8'));
const P = JSON.parse(fs.readFileSync(path.join(__dirname, 'block-panel.json'), 'utf8'));

const byName = new Map();
for (const b of Object.values(P.blocks)) {
  if (!byName.has(b.name)) byName.set(b.name, []);
  byName.get(b.name).push(b);
}
const dsBlocks = new Map();
for (const r of DS) {
  const k = `${r.blockType}-${r.block}`;
  dsBlocks.set(k, (dsBlocks.get(k) || 0) + 1);
}
console.log('dataset 记录数', DS.length, '| 去重板块数', dsBlocks.size, '| 去重股票数', new Set(DS.map(r => r.code)).size);
console.log('面板板块数', Object.keys(P.blocks).length, '| 去重名称', byName.size);

let hit = 0, miss = 0; const missList = [];
for (const [k, n] of dsBlocks) {
  const name = k.split('-').slice(1).join('-');
  if (byName.has(name)) hit += n; else { miss += n; missList.push(k); }
}
console.log('\n按记录数：能 join 上', hit, '| 未匹配', miss, `(${(miss / DS.length * 100).toFixed(1)}%)`);
console.log('未匹配板块（前 25）:', missList.slice(0, 25).join(' , '));

// 日期覆盖
const dsDates = new Set(DS.map(r => r.D));
console.log('\ndataset 日期数', dsDates.size, [...dsDates].sort().slice(0, 5).join(','), '...', [...dsDates].sort().slice(-5).join(','));
const pset = new Set(P.dates);
const inPanel = [...dsDates].filter(d => pset.has(d));
console.log('dataset 日期在面板中的', inPanel.length, '/', dsDates.size);
console.log('不在面板的 dataset 日期:', [...dsDates].filter(d => !pset.has(d)).sort().slice(0, 10).join(','));

// 标签可用性
const lab = DS.filter(r => r.o1 != null);
console.log('\n有 o1 标签的行', lab.length, `(${(lab.length / DS.length * 100).toFixed(1)}%)`);
const early = lab.filter(r => r.D < '20250101').length, late = lab.filter(r => r.D >= '20250101').length;
console.log('  2024 及以前', early, '| 2025 及以后', late);
const byYear = {};
lab.forEach(r => { const y = r.D.slice(0, 4); byYear[y] = (byYear[y] || 0) + 1; });
console.log('  按年', JSON.stringify(byYear));
console.log('  s_isLimit0935=1 的行', lab.filter(r => r.s_isLimit0935 === 1).length, `(${(lab.filter(r => r.s_isLimit0935 === 1).length / lab.length * 100).toFixed(1)}%)`);
