const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'js', 'strategy.js'), 'utf8');
const ctx = vm.createContext({});
vm.runInContext(source, ctx, { filename: 'web/js/strategy.js' });

const dates = {
  td: '20261231',
  pd1: '20261230',
  pd2: '20261229',
  pd3: '20261228',
  pd4: '20261225',
  nd1: '20270104',
};

test('板块数据解析保留资金、早盘与3/5/10日区间字段', () => {
  const obj = {};
  ctx.handleRate(obj, {
    '指数简称': '测试板块',
    'code': '881000',
    '指数@涨跌幅:前复权[20261230]': '1.5',
    '指数@分时涨跌幅:前复权[20261231 09:35]': '1.8',
    '指数@分时涨跌幅:前复权[20261231 09:33]': '1.5',
    '指数@dde大单净额[20261230]': '1200000',
    '指数@分时资金流向[20261231 09:35]': '300000',
    '指数@分时dde大单净额[20261231 09:35]': '200000',
    '指数@分时主力资金流向[20261231 09:35]': '260000',
    '指数@区间涨跌幅:不复权[20261228-20261230]': '3.1',
    '指数@区间涨跌幅:不复权[20261224-20261230]': '5.2',
    '指数@区间涨跌幅:不复权[20261217-20261230]': '9.8',
  }, 'block', dates);

  assert.equal(obj.blockMetrics.ydChg, 1.5);
  assert.equal(obj.blockMetrics.ret3, 3.1);
  assert.equal(obj.blockMetrics.ret5, 5.2);
  assert.equal(obj.blockMetrics.ret10, 9.8);
  assert.equal(obj.blockMetrics.earlyChg, 1.8);
  assert.ok(Math.abs(obj.blockMetrics.earlyDelta - 0.3) < 1e-12);
  assert.equal(obj.blockMetrics.mainFlow0935, 260000);
  assert.equal(obj.blockMetrics.ddeRatio0935, undefined);
});

test('板块结构链只取通过闸门且评分前5的板块', () => {
  const makeItem = (name, metricValue, overrides = {}) => ({
    code: name,
    指数简称: name,
    M01: 110, M05: 108, M10: 107, M21: 100, M60: 90,
    prevM05: 106, prevM60: 89,
    macdDiff: 2, macdDea: 1, macdMacd: 1, prevMacdDiff: 0.9, prevMacdDea: 0.8, prevMacdMacd: 0.9,
    blockMetrics: {
      ydChg: metricValue, ret3: metricValue, ret5: metricValue, ret10: metricValue,
      earlyChg: metricValue, earlyDelta: 0.5,
      ydDdeNet: metricValue * 1000, flow0935: metricValue * 1000,
      ddeNet0935: metricValue * 1000, mainFlow0935: metricValue * 1000,
    },
    ...overrides,
  });

  const items = [
    makeItem('弱1', 1),
    makeItem('弱2', 2),
    ...Array.from({ length: 6 }, (_, i) => makeItem('强' + (i + 1), 5)),
  ];
  ctx.computeBlockCrossSection(items);

  const eligible = items.filter((item) => item.structureEligible);
  const strong = items.filter((item) => ctx.evaluateBlockStrong(item).isStrong);
  assert.equal(eligible.length, 6);
  assert.equal(strong.length, 5);
  assert.ok(strong.every((item) => item.structureRank >= 1 && item.structureRank <= 5));
  assert.equal(items.find((item) => item.structureRank === 6).structureStrong, false);
});

test('关键资金字段缺失或板块过热会被硬闸门淘汰', () => {
  const base = {
    M01: 110, M05: 108, M10: 107, M21: 100, M60: 90,
    prevM05: 106, prevM60: 89,
    macdDiff: 2, macdDea: 1, macdMacd: 1, prevMacdDiff: 0.9, prevMacdDea: 0.8, prevMacdMacd: 0.9,
    blockMetrics: {
      ydChg: 2, ret3: 4, ret5: 6, ret10: 10,
      earlyChg: 1.5, earlyDelta: 0.4,
      ydDdeNet: 1000, flow0935: 1000, ddeNet0935: 1000, mainFlow0935: 1000,
    },
  };
  const missingFlow = { ...base, 指数简称: '缺资金流向', blockMetrics: { ...base.blockMetrics, flow0935: null } };
  const overheat = { ...base, 指数简称: '过热', M10: 103, M01: 120, M60: 100 };
  const items = [missingFlow, overheat];
  ctx.computeBlockCrossSection(items);

  assert.equal(missingFlow.structureConditions.flowOk, false);
  assert.equal(overheat.structureConditions.notOverheat, false);
  assert.equal('fundMainOk' in missingFlow.structureConditions, false);
  assert.equal('fundDdeNetOk' in missingFlow.structureConditions, false);
  assert.equal('earlyFadeOk' in missingFlow.structureConditions, false);
  assert.equal(items.some((item) => item.structureStrong), false);
});

test('B3 沿用旧 V7 flowOk：资金流向与大单净额不能同时为负，单项为负可由评分处理', () => {
  const makeItem = (name, flow, ddeNet) => ({
    code: name,
    指数简称: name,
    M01: 110, M05: 108, M10: 107, M21: 100, M60: 90,
    prevM05: 106, prevM60: 89,
    macdDiff: 2, macdDea: 1, macdMacd: 1, prevMacdDiff: 0.9, prevMacdDea: 0.8, prevMacdMacd: 0.9,
    blockMetrics: {
      ydChg: 2, ret3: 4, ret5: 6, ret10: 10,
      earlyChg: 1.5, earlyDelta: 0.2,
      ydDdeNet: 1000, flow0935: flow, ddeNet0935: ddeNet, mainFlow0935: 1000,
    },
  });
  const mixed = makeItem('一正一负', 1000, -200);
  ctx.computeBlockCrossSection([mixed]);
  assert.equal(mixed.structureConditions.flowOk, true);

  const bothNegative = makeItem('同时为负', -100, -200);
  ctx.computeBlockCrossSection([bothNegative]);
  assert.equal(bothNegative.structureConditions.flowOk, false);
});

test('早盘回落只影响早盘评分，不再作为独立硬门槛一票否决', () => {
  const makeItem = (name, earlyChg, earlyDelta, fundValue = 1000) => ({
    code: name,
    指数简称: name,
    M01: 110, M05: 108, M10: 107, M21: 100, M60: 90,
    prevM05: 106, prevM60: 89,
    macdDiff: 2, macdDea: 1, macdMacd: 1, prevMacdDiff: 0.9, prevMacdDea: 0.8, prevMacdMacd: 0.9,
    blockMetrics: {
      ydChg: 2, ret3: 4, ret5: 6, ret10: 10,
      earlyChg, earlyDelta,
      ydDdeNet: fundValue, flow0935: fundValue, ddeNet0935: fundValue, mainFlow0935: fundValue,
    },
  });
  const fading = makeItem('回落但早盘仍强', 2.5, -0.27, 2000);
  const others = Array.from({ length: 9 }, (_, i) => makeItem('对比' + i, 0.5, -0.8 - i * 0.01));
  const items = [fading, ...others];
  ctx.computeBlockCrossSection(items);

  assert.equal('earlyFadeOk' in fading.structureConditions, false);
  assert.equal(fading.structureConditions.earlyScoreOk, true);
  assert.equal(fading.structureEligible, true);
  assert.ok(fading.blockScores.early < 100);
});

test('B1 沿用原 V7 口径：允许 MA5 低于 MA21，只要 M01 高于各均线且均线与 MACD 改善', () => {
  const item = {
    M01: 2623.892, M05: 2541.984, M10: 2565.814, M21: 2607.572, M60: 2561.994,
    prevM05: 2519.173, prevM60: 2560.485,
    macdDiff: -13.604, macdDea: -8.691, macdMacd: -9.826,
    prevMacdDiff: -19.596, prevMacdDea: -7.463, prevMacdMacd: -24.266,
    blockMetrics: {
      ydChg: 2.0016, ret3: 5.4158, ret5: 4.5444, ret10: 0.801,
      earlyChg: 0.9123, earlyDelta: 0.1506,
      ydDdeNet: 23321366, flow0935: 30629473, ddeNet0935: 9046061,
      mainFlow0935: 8916565,
    },
  };
  ctx.computeBlockCrossSection([item]);

  assert.equal(item.structureConditions.trendOk, true);
});

test('板块查询和结构闸门不再使用分时DDE大单净量', () => {
  const industryQuestions = ctx.getQuestions('block-行业', dates, null, null);
  const conceptQuestions = ctx.getQuestions('block-概念', dates, null, null);
  assert.ok([...industryQuestions, ...conceptQuestions].every((question) => !question.includes('dde大单净量')));

  const item = {
    code: '885753',
    指数简称: '网约车',
    M01: 110, M05: 108, M10: 107, M21: 100, M60: 90,
    prevM05: 106, prevM60: 89,
    macdDiff: 2, macdDea: 1, macdMacd: 1, prevMacdDiff: 0.9, prevMacdDea: 0.8, prevMacdMacd: 0.9,
    blockMetrics: {
      ydChg: 3.2, ret3: 3.7, ret5: 2.8, ret10: 2.7,
      earlyChg: 2.5, earlyDelta: -0.27,
      ydDdeNet: 353638900, flow0935: 382944070, ddeNet0935: 281939150, mainFlow0935: 345109480,
    },
  };
  ctx.computeBlockCrossSection([item]);
  assert.equal('fundDdeRatioOk' in item.structureConditions, false);
  assert.equal('ddeRatio0935' in item.blockMetrics, false);
});
