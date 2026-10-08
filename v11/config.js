/**
 * V11 全部可调参数
 *
 * 设计原则（来自 2026-09-15 外部调研后的定稿）：
 *   1. 板块层「今日延续」不再用瞬时排名（09:35 全市场前 5），改用多周期持续性
 *      —— 瞬时涨幅排名在 A 股自带反转属性（清华五道口：T+1 致强反转）。
 *   2. 买点必须区分「可成交 / 09:35 已封板」两条曲线，封板样本不计入可执行绩效。
 *   3. 卖出默认 hold_1d（次日开盘卖），这是三方独立来源一致支持的结论。
 */
'use strict';

const BLOCK_MODES = {
  /* V9 字面口径：rank ≤ 5。⚠ 实测这是个陷阱：
     问财返回的排名基数是 1339（全市场板块数），rank ≤ 5 意味着前 0.37%，
     在 658 个交易日里几乎从不触发（每日入选中位数 = 0 个板块）。
     能跑出信号是因为 v9/build-dataset.js 用的 '09:35涨跌幅排名' 实际是「页内名次」而非全市场名次。 */
  v9literal: {
    useInstantRank: true,
    instantRankMax: 5,
    instantRankPctMax: null,
    persist3Pct: null, persist5Pct: null, rps60Min: null, volShareUp: false,
    requireAboveMa21: true, requireMa5Up: true, requirePrevUp: true,
    minLimitUp: 1, requireDdePositive: true, requireIntradayFlowOk: true,
    maxStrongBlocks: 999,
  },
  /* V9 可比口径：瞬时排名的分位数阈值（与 V11 的入选数量级对齐） */
  v9: {
    useInstantRank: true,
    instantRankMax: null,
    instantRankPctMax: 0.02,
    persist3Pct: null, persist5Pct: null, rps60Min: null, volShareUp: false,
    requireAboveMa21: true, requireMa5Up: true, requirePrevUp: true,
    minLimitUp: 1, requireDdePositive: true, requireIntradayFlowOk: true,
    maxStrongBlocks: 999,
  },
  /* V11 定稿：只用「3 日 + 5 日累计涨幅分位」+ 趋势 + 广度。
     ⚠ 证据链（两轮，第二轮推翻了第一轮的结论，如实保留）：
       [第 1 轮 validate.js] 加 60 日 RPS + 成交额占比后，前瞻 5/10/20 日显著劣于随机
         （v11_overfit: h5 −0.045 t−2.58 / h10 −0.081 t−4.73 / h20 −0.108 t−6.62）
         → 剔除这两个条件。
       [第 2 轮 attribution.js 双基准] 剔除后的 +0.041 (t3.33) 只在「受限基准」下成立；
         换成「全池基准」（当日全部有分位板块内随机抽）后归零（−0.0005），
         且按年拆开：2024 −0.030 / 2025 −0.018 / 2026 +0.038 —— 正效果量全部来自 2026。
         V9 的瞬时排名同样经不起全池基准（−0.021）与年份拆分。
         → 结论：板块层在 1~20 日尺度上没有可复现的选股能力。
       本配置保留为「当前最优候选」，但**不应再被当作 alpha 源**；
       建议降级为风险过滤器（排除极端过热板块），验收标准改为回撤而非收益。 */
  v11: {
    useInstantRank: false, instantRankMax: null, instantRankPctMax: null,
    persist3Pct: 0.10,
    persist5Pct: 0.10,
    rps60Min: null,
    volShareUp: false,
    requireAboveMa21: true,
    requireMa5Up: true,
    requirePrevUp: true,
    minLimitUp: 1,
    requireDdePositive: false,
    requireIntradayFlowOk: false,
    maxStrongBlocks: 999,
  },
  /* 被证伪的配置（保留供复现）：在 v11 基础上叠加 RPS + 量能 */
  v11_overfit: {
    useInstantRank: false, instantRankMax: null, instantRankPctMax: null,
    persist3Pct: 0.10, persist5Pct: 0.10,
    rps60Min: 80, volShareUp: true,
    requireAboveMa21: true, requireMa5Up: true, requirePrevUp: true,
    minLimitUp: 1, requireDdePositive: false, requireIntradayFlowOk: false,
    maxStrongBlocks: 999,
  },
  /* 消融 A：只叠加 RPS、不含量能 —— 隔离 RPS 的单独贡献 */
  noVol: {
    useInstantRank: false, instantRankMax: null, instantRankPctMax: null,
    persist3Pct: 0.10, persist5Pct: 0.10,
    rps60Min: 80, volShareUp: false,
    requireAboveMa21: true, requireMa5Up: true, requirePrevUp: true,
    minLimitUp: 1, requireDdePositive: false, requireIntradayFlowOk: false,
    maxStrongBlocks: 999,
  },
  /* persistOnly 与定稿 v11 同参，保留别名以免旧脚本失效 */
  persistOnly: {
    useInstantRank: false, instantRankMax: null, instantRankPctMax: null,
    persist3Pct: 0.10, persist5Pct: 0.10,
    rps60Min: null, volShareUp: false,
    requireAboveMa21: true, requireMa5Up: true, requirePrevUp: true,
    minLimitUp: 1, requireDdePositive: false, requireIntradayFlowOk: false,
    maxStrongBlocks: 999,
  },
};

/* 盘前计划层参数（v11/plan/config.js 是唯一来源，此处只挂载引用，避免两处阈值分叉） */
const { PLAN_CFG } = require('./plan/config');

module.exports = {
  paths: {
    blockPanel: 'v11/data/block-panel.json',
    stockPanel: 'v11/data/stock-panel.json',
    kline: 'v11/data/kline-cache.json',
    dataset: 'v11/data/dataset-v11.json',
    reports: 'v11/reports',
  },

  /* 盘前计划（v11/plan/*）：计划夜 → 次一交易日的计划对象 + 验证分档 */
  plan: PLAN_CFG,

  block: {
    mode: 'v11',
    modes: BLOCK_MODES,
    /* 用于「强势板块过多」刹车：当日通过板块数上限（默认关闭） */
    minMembers: 3,
  },

  stock: {
    /* 昨日强：归一主板 10% 基准后的下限。V9=7；调研建议放宽到 3~5 换样本量 */
    pd1ChgMin: 3,
    /* 今日 09:35 涨幅下限 */
    chg0935Min: 2,
    /* 09:35 距涨停的最小距离（%）—— 用来判定「买得进」 */
    limitBuffer: 0,
    /* 09:35 - 09:33 容忍度，防高开跳水 */
    deltaMin: -3,
    /* 板块内今日涨幅排名上限 */
    rank0935Max: 5,
    /* 官方全市场排名的分位上限（0~1，null=不启用） */
    rankPctMax: 0.10,
    /* 09:35 价格必须站上当日开盘价（需 K 线 open，null=不启用） */
    requireAboveOpen: true,
    /* 昨日涨停时，前一日不能也涨停（只在「首次强」出手） */
    requireFirstLimitUp: false,
    /* 热度榜范围 */
    heatMin: 1,
    heatMax: 500,
    /* 资金流硬门槛：调研确认涨停日净流出是账本机制必然，故只做负向过滤 */
    flowMustPositive: false,
  },

  /* 卖出规则 */
  rules: {
    default: 'hold_1d_open',        // V11 默认：次日开盘卖
    hardStopLoss: -99,              // 硬止损已禁用（-7% 实测帮倒忙）
    takeProfit: null,
    maxHold: 15,                    // 非时间型规则的硬上限持有天数（超过则收盘平仓）
  },

  /* 成本：万 2.5 佣金 + 万 5 滑点，双边 */
  cost: {
    commission: 0.00025,
    slippage: 0.0005,
    /* 单边最低佣金按「比例」近似，不引入最低 5 元以避免小资金失真 */
  },

  /* 统计检验 */
  stats: {
    bootstrapIters: 5000,
    cscvBlocks: 10,                 // CSCV 的 S（需为偶数）
    seed: 20260915,
  },
};
