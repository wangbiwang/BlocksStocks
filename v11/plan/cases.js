/**
 * V11 盘前计划层 —— 四个历史龙头的回归基准
 *
 * 这些数值全部取自本仓库现有数据（v9/dataset.json 的 s_pd1* / b_* 字段 +
 * v11/data/stock-panel.json 的实测量），不是外部转述。
 *
 * 它们的作用是「回归硬约束」：任何调参若把其中任意一只筛掉，即判定失败。
 * ⚠ 同时也是过拟合风险的来源 —— 因此这四例只用来做「不得漏」的约束，
 *   参数的正经调优样本是 replay.js 的 145 个配对，验收看的是分档区分度与回撤。
 */
'use strict';

const CASES = [
  {
    name: '长白山',
    code: 'sh603099',
    plainCode: '603099',
    planDate: '20240103',      // 信号日（计划指向的交易日）
    sourceDate: '20240102',    // 计划夜（数据截止日）
    block: '旅游及酒店',
    blockType: '行业',
    /* 板块层（≤ sourceDate） */
    blockChg: 2.0016,          // 计划夜板块涨幅
    blockZt: 1,                // 计划夜板块涨停家数
    blockDde: 23321366,
    blockFlow: 26904960,
    blockRank: 58,
    blockRankBase: 1339,
    /* 个股层（≤ sourceDate） */
    pd1Chg: 10.013,
    rankInBlock: 1,
    rank: 45, rankBase: 5543,  // 全市场排名分位 0.81%
    dde: 38743422,
    flow: -5346796,            // ⚠ 为负 —— 不得加「资金流向>0」门槛
    heat: 138,
    mv: 4394721600,            // 43.9 亿
    contLimitUp: 0,            // 连板天数 = 0（首发强）
    /* 敏感度标记：该案例的板块层靠 chg>2 的一条兜底分支通过，超出量仅 0.0016 */
    sensitive: 'blockRankOrChg: chg 2.0016 vs 阈值 2（超出 0.08%）',
  },
  {
    name: '我爱我家',
    code: 'sz000560',
    plainCode: '000560',
    planDate: '20240516',
    sourceDate: '20240515',
    block: '房地产',
    blockType: '行业',
    blockChg: 1.6115,
    blockZt: 4,
    blockDde: 1514044200,
    blockFlow: 2468168200,
    blockRank: 30,
    blockRankBase: 1339,
    pd1Chg: 7.589,
    /* ⚠ 2026-10-13 修正：计划层报告的是「跨板块去重后归属板块」内的排名。
       该票同属 房地产(3) / 物业管理(4) / 租售同权(1)，去重取最优 → 归属「租售同权」。
       重建板块成员面板（2026-10-13，日期数 117→138）后归属由「房地产」变为「租售同权」，
       故期望值由 3 改为 1；各板块内的原始排名见 rankInBlockByBlock。
       ⚠ 真正导致它在**实时通路**上落选的不是这个排名，而是板块层排序的第三键
       （pd1ChgNorm 降序）：当夜 6 个候选板块的领头标的全是 rankInBlock=1 且同档分，
       我爱我家昨日涨幅最低（7.589）→ 排第 6 → 被 maxBlocks=3 截断。
       详见 .workbuddy/memory/2026-10-13.md。 */
    rankInBlock: 1,
    rankInBlockByBlock: { 房地产: 3, 物业管理: 4, 租售同权: 1 },
    rank: 45, rankBase: 5543,
    dde: 101941949,
    flow: -17357720,
    heat: 44,
    mv: 5419880838.51,         // 54.2 亿
    contLimitUp: 0,
    /* 敏感度标记：板块层 chg 1.6115 < 2 且 rank 30 > 20，
       只能走 isSuperHotBase 分支通过 */
    sensitive: 'blockCriteria: rankOrChg 不通过（chg 1.61 / rank 30），依赖 isSuperHotBase',
  },
  {
    name: '大众交通',
    code: 'sh600611',
    plainCode: '600611',
    planDate: '20240711',
    sourceDate: '20240710',
    block: '网约车',
    blockType: '概念',
    blockChg: 3.2045,
    blockZt: 4,
    blockDde: 353638900,
    blockFlow: 101825120,
    blockRank: 9,
    blockRankBase: 1339,
    pd1Chg: 9.969,
    rankInBlock: 4,
    rank: 49, rankBase: 5542,
    dde: 85818054,
    flow: -172263102.7,
    heat: 54,
    mv: 5518506764.92,         // 55.2 亿
    contLimitUp: 0,
    sensitive: null,
  },
  {
    name: '深圳华强',
    code: 'sz000062',
    plainCode: '000062',
    planDate: '20240816',
    sourceDate: '20240815',
    block: '华为海思概念股',
    blockType: '概念',
    blockChg: 2.3441,
    blockZt: 2,
    blockDde: 214576580,
    blockFlow: 138747450,
    blockRank: 54,
    blockRankBase: 1339,
    pd1Chg: 9.989,
    rankInBlock: 2,
    rank: 49, rankBase: 5543,
    dde: 74909723.6,
    flow: -45293371,
    heat: 155,
    mv: 10005547106.28,        // 100.1 亿
    contLimitUp: 0,
    sensitive: null,
  },
];

/** 计量口径：四案例归一昨日涨幅（全部主板，无需 ÷2） */
function normalizedPd1Chg(c) { return c.pd1Chg; }

/** 四案例的分位（用于断言 ≤1% 档）= rank / rankBase */
function rankPct(c) { return c.rank / c.rankBase; }

module.exports = { CASES, normalizedPd1Chg, rankPct };
