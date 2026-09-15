const fs = require('fs');
const path = require('path');
const vm = require('vm');

const sandbox = {};
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(__dirname, 'js', 'strategy-v9.js'), 'utf8'), sandbox);
const { evaluateStockV9 } = sandbox.StrategyV9;

const td = '20260812';
const pd1 = '20260811';
const pd2 = '20260808';
// fPd1/f0935 默认给正值：资金流向闸开启后，正常票要有净流入才可能命中
const mkItem = ({
  code,
  pd1Chg,
  heat = 100,
  chg0933 = 5.346,
  chg0935 = 7.664,
  fPd1 = 8000000,
  f0933 = 5000000,
  f0935 = 6000000,
  n0933 = 0,
  n0935 = 0,
  pd2Chg = 0,
}) => ({
  code,
  [pd1]: { 涨跌幅: pd1Chg, 热度排名: heat, 资金流向: fPd1 },
  [pd2]: { 涨跌幅: pd2Chg },
  [`${td} 09:33`]: { 涨跌幅: chg0933, 资金流向: f0933, 大单净额: n0933 },
  [`${td} 09:35`]: { 涨跌幅: chg0935, 资金流向: f0935, 大单净额: n0935 },
  '09:35涨跌幅排名': 1,
  '昨日涨跌幅排名': 1,
});
const ctx = { blockStrong: true, blockRank0935: 1, nStrongBlocks: 1, marketOk: true };

const CASES = [
  { name: '主板昨日 +8.18% 且今日资金弱仍通过', item: mkItem({ code: '600000', pd1Chg: 8.1766, f0933: 20000000, f0935: 16794982, n0935: -5093945 }), expect: true },
  { name: '创业板昨日 +8.18% 今日资金弱应剔除', item: mkItem({ code: '301230', pd1Chg: 8.1766, f0933: 20000000, f0935: 16794982, n0935: -5093945 }), expect: false },
  { name: '创业板昨日 +8.18% 即使今日资金健康也应剔除', item: mkItem({ code: '301230', pd1Chg: 8.1766, f0933: 10000000, f0935: 16000000, n0935: 5000000 }), expect: false },
  { name: '创业板昨日 +14.5% 折算后接近涨停仍通过', item: mkItem({ code: '301230', pd1Chg: 14.5, f0933: 20000000, f0935: 16794982, n0935: -5093945 }), expect: true },
  { name: '昨日涨停且昨日热度 600 应通过', item: mkItem({ code: '600000', pd1Chg: 10, heat: 600 }), expect: true },
  { name: '昨日未涨停且昨日热度 600 应剔除', item: mkItem({ code: '600000', pd1Chg: 8, heat: 600 }), expect: false },
  { name: '今日涨停但昨日未涨停且热度 600 应剔除', item: mkItem({ code: '600000', pd1Chg: 8, heat: 600, chg0935: 10 }), expect: false },
  { name: '昨日未涨停但昨日热度前 500 仍通过', item: mkItem({ code: '600000', pd1Chg: 8, heat: 5 }), expect: true },

  // —— 资金流向：默认不做硬门槛（回测证明会误杀龙头），只影响评分 ——
  { name: '资金净流出不影响命中（资金闸默认关闭）', item: mkItem({ code: '600000', pd1Chg: 9.98, heat: 265, chg0935: 10.02, fPd1: -81651426, f0935: -38477936 }), expect: true },
  { name: '资金双净流入不影响命中', item: mkItem({ code: '600000', pd1Chg: 9.98, heat: 265, chg0935: 10.02, fPd1: 28091222, f0935: 14724469 }), expect: true },

  // —— 新鲜度闸：昨日涨停时，前一日不能也涨停 ——
  { name: '昨日涨停但前一日也涨停（连板中段）应剔除', item: mkItem({ code: '603042', pd1Chg: 9.98, pd2Chg: 9.98, heat: 265, chg0935: 10.02 }), expect: false },
  { name: '昨日涨停且前一日未涨停（首次强）应通过', item: mkItem({ code: '603042', pd1Chg: 9.98, pd2Chg: -2.16, heat: 265, chg0935: 10.02 }), expect: true },

  // —— 实盘案例：华脉科技 20260909（三连板一字 + 封板资金出逃）——
  { name: '华脉科技 20260909 应被两道闸同时挡下', item: mkItem({ code: '603042', pd1Chg: 9.98055736, pd2Chg: 9.97861725, heat: 265, chg0933: 10.017678255745444, chg0935: 10.017678255745444, fPd1: -81651426.52, f0933: -36660971.7, f0935: -38477935.7, n0933: 15491806.4, n0935: 14724469.4 }), expect: false },
];

let pass = 0;
let fail = 0;
for (const c of CASES) {
  const r = evaluateStockV9(c.item, { td, pd1, pd2 }, ctx);
  const ok = r.isHit === c.expect;
  if (ok) pass++; else fail++;
  const failed = Object.entries(r.checks).filter(([, v]) => !v).map(([k]) => k).join(',');
  console.log(`${ok ? '✅' : '❌'} ${c.name}  ${ok ? '' : '未满足: ' + failed}`);
}
const scoreOut = evaluateStockV9(mkItem({ code: '600000', pd1Chg: 9.98, heat: 265, chg0935: 10.02, fPd1: -81651426, f0935: -38477936 }), { td, pd1, pd2 }, ctx).score;
const scoreIn = evaluateStockV9(mkItem({ code: '600000', pd1Chg: 9.98, heat: 265, chg0935: 10.02, fPd1: 28091222, f0935: 14724469 }), { td, pd1, pd2 }, ctx).score;
console.log(`资金评分抽查：净流出 ${scoreOut} / 净流入 ${scoreIn} ${scoreIn > scoreOut ? '（加分生效）' : '（加分未生效！）'}`);

console.log(`\nStock V9 用例通过: ${pass}/${CASES.length}  失败: ${fail}/${CASES.length}`);
process.exit(fail === 0 ? 0 : 1);
