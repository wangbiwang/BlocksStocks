/**
 * V11 盘前计划层 —— 全部可调参数
 *
 * 定位：在 sourceDate（= 计划夜）收盘后，只用「≤ sourceDate」的数据产出一份计划，
 * 指向 planDate（= sourceDate 的次一交易日）。次日再用该日 09:35 的快照做验证。
 *
 * 设计依据（全部为本仓库实测，非外部转述）：
 *   1. 四个历史龙头（长白山 20240103 / 我爱我家 20240516 / 大众交通 20240711 /
 *      深圳华强 20240816）在各自的计划夜就同时满足：
 *      板块候选 + 归一昨日涨幅≥7 + 板块内昨日排名≤5 + 昨日 dde>0 + 首发强 + 热度≤500。
 *      这四条共同构成「回归硬约束」，任何调参都不得把它们筛掉（见 test/plan-cases.js）。
 *   2. ⚠ `b_strong`（= evaluateBlockStrong）与 `b_strong_v9`（= evaluateBlockStrongV9）
 *      都含 td 09:35 字段（change2 / flowOk / superHot / mainLine / 09:35 资金），
 *      **不可用于盘前计划**。计划夜唯一可用的板块口径是 v9 预筛页的候选口径：
 *      evaluateBlockYesterday.isYesterday || isSuperHotBase（全 pd1）。
 *   3. 市值上限取 500 亿：面板 6185 个观测里，500–1000 亿区间的涨停率 9.0%，
 *      只比 0–500 亿各区间的 10.0%~11.8% 低约 1.5pp；而 >1000 亿骤降到 4.6%。
 *      200 亿则会砍掉涨停率 10.2% 的 200–500 亿区间，无数据支持。
 *   4. 全市场排名分位**不作硬门槛**：在昨日涨幅≥7% 的 902 个观测里，分位 p50=1.69%、
 *      ≤1% 只覆盖 31.2%，硬切 ≤1% 会砍掉 69% 的候选，且四案例实测 0.81%~0.88%
 *      正好贴着阈值 —— 典型过拟合形态。故改为四档打分，截断交给排序与数量上限。
 */
'use strict';

const PLAN_CFG = {
  /* ===== 板块层 ===== */
  /* 'preselect' = v9 预筛页候选口径（isYesterday || isSuperHotBase），纯 pd1，默认
     'v8strong'  = evaluateBlockStrong，⚠ 含 td 09:35，仅作对照，计划模式禁用 */
  blockCriteria: 'preselect',
  /* rankOrChg 的兜底分支：昨日排名 ≤ 20 或 昨日涨幅 > 2%。
     可选的放宽口径（昨日全市场排名分位上限），null = 不启用。
     实测：旅游及酒店 20240102 的 chg = 2.0016，仅比 2% 高 0.0016 —— 极度贴线，
     是否启用见 test/plan-sensitivity.js 的输出。 */
  blockRankOrChgPctMax: null,

  /* ===== 计划规模 ===== */
  /* 计划板块数上限（按「板块内最好的一只标的」的字典序位置排序后截断）。
     ⚠ 2026-10-13 由 3 改为 5，依据（全部在修正后的同源数据上实测，见
        .workbuddy/memory/2026-10-13.md 与 docs/优化验收报告.html）：
       1) 原值 3 会让四案例闸门**假通过**：离线成员面板陈旧时该夜只剩 1 个板块，
          截断永远切不到东西；成员面板修好后闸门立刻掉到 3/4（我爱我家落选）。
          四案例是仓库自己声明的「任何调参都不得筛掉」的硬约束，故必须修复。
       2) 5 是「能恢复 4/4 的最小值」（3/4/5 三个板块数下仍在候选池内的板块恰为 5 个）。
       3) 样本代价：笔数 135→146，all 均值 +0.18%→+0.20%、胜率 51.9%→52.1%，
          ok−invalid 配对差 −3.74→−3.75（不变），按年 2024 1.27→1.24、2025 持平、
          2026（唯一样本外年）−0.85→−0.74。DSR 0.143→0.132 —— 基本中性。
       4) ⚠ 浏览器侧有一份**内联副本** v9/js/plan.js:27，改这里必须同步改那边。 */
  maxBlocks: 5,
  maxPicksPerBlock: 3,   // 每个板块的计划标的数上限

  /* ===== 个股层硬门槛（全 AND，全部只用 ≤ pd1 数据） ===== */
  pd1ChgMin: 7,          // 归一主板 10% 基准后的昨日涨幅下限（创业板/科创板原值 ÷2）
  rankInBlockMax: 5,     // 板块内昨日涨幅排名上限
  requireDdePositive: true,   // 昨日 dde 大单净额 > 0
  requireFresh: true,    // 昨日涨停时，前一日不得也涨停（只在「首发强」出手）
  heatMax: 500,          // 昨日热度排名上限（缺失视为通过）
  mvMax: 500e8,          // 流通市值上限（a股市值不含限售股），500 亿
  mvMin: null,           // 流通市值下限：不设（0–50 亿区间涨停率最高）

  /* ===== 明确不得启用的条件（会导致历史案例被筛掉，见 test/plan-cases.js） ===== */
  forbidden: {
    requireFlowPositive: false,   // N1：四案例昨日资金流向全为负
    requireMaAlignment: false,    // N2：四案例 s_cond.trend12 全为 false
    amtMin: null,                 // N5：面板 amt 仅 72/165 日有，四个计划夜只有 1 个有
  },

  /* ===== 打分档位（仅影响排序，不影响是否入选） ===== */
  rankPctTiers: [                // 昨日全市场涨幅排名分位
    { max: 0.01, score: 6 },
    { max: 0.02, score: 4 },
    { max: 0.05, score: 2 },
    { max: Infinity, score: 0 },
  ],
  mvTiers: [                     // 流通市值分档
    { max: 50e8, score: 2 },
    { max: 200e8, score: 4 },
    { max: 500e8, score: 2 },
    { max: Infinity, score: 0 },
  ],

  /* ===== 次日验证分档 ===== */
  grade: {
    okChg0935Min: 2,   // 09:35 涨幅 ≥ 2% 且站上开盘价且未走弱 → ok
    weakDeltaMin: -3,  // 09:35 - 09:33 ≥ -3 视为「未走弱」
  },

  /* ===== 日期区间（null = 不限制） ===== */
  dates: { from: null, to: null },
};

module.exports = { PLAN_CFG };
