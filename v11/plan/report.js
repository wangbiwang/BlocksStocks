/**
 * V11 盘前计划层 —— 报告输出
 *
 * 与 V11 现有报告（backtest-v11.json / validate.json / attribution.json）同构：
 * 同时落 JSON（机器读）与 Markdown（人读），字段名与 metrics.summarize 的输出保持一致。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const config = require('../config');

const ROOT = path.join(__dirname, '..', '..');
const OUTDIR = path.join(ROOT, config.paths.reports);

function num(x, d = 2) { return Number.isFinite(x) ? Number(x).toFixed(d) : '-'; }

function statRow(x) {
  if (!x) return '| - | - | - | - | - | - | - |';
  return `| ${x.label} | ${x.n} | ${num(x.winRate, 1)} | ${num(x.avg)} | ${num(x.median)} | ${x.pf === null ? '-' : num(x.pf)} | ${num(x.maxDD, 1)} |`;
}

function toMarkdown(res) {
  const { pooled: p, coverage: c, gate: g } = res;
  const L = [];
  L.push('# 盘前计划层 · 历史回放报告');
  L.push('');
  L.push(`- 生成时间：${res.generatedAt || new Date().toISOString()}`);
  L.push(`- 模式：${res.quick ? '快速（跳过自助法）' : '完整'}，耗时 ${((res.elapsedMs || 0) / 1000).toFixed(1)}s`);
  L.push(`- 数据：v11/data/stock-panel.json（个股快照）+ block-panel.json（板块）+ block-members.json（当日成员）+ kline-cache.json（真实 OHLC）`);
  L.push('');
  L.push('## 一、四案例闸门（回归硬约束）');
  L.push('');
  L.push(`**${g.pass}/${g.total}** ${g.pass === g.total ? '通过' : '失败'}`);
  L.push('');
  L.push('| 案例 | 计划夜 | 计划指向 | 命中 | 板块内排名 | 计划类型 | 敏感度 |');
  L.push('|---|---|---|---|---|---|---|');
  for (const r of g.rows) {
    L.push(`| ${r.name} | ${r.sourceDate} | ${r.planDateActual} | ${r.hit ? '✅' : '❌'} | ${r.rankInBlock ?? '-'}（基准 ${r.expectedRankInBlock}） | ${r.planType || '-'} | ${r.sensitive || '-'} |`);
  }
  L.push('');
  L.push('## 二、覆盖');
  L.push('');
  L.push('| 指标 | 值 |');
  L.push('|---|---|');
  L.push(`| 个股面板计划夜总数 | ${c.srcTotal} |`);
  L.push(`| 本区间参与回放 | ${c.srcDatesInPanel} |`);
  L.push(`| 成功产出计划 | ${c.planned} |`);
  L.push(`| 有可验证标的 | ${c.pairsWithVerification} |`);
  L.push(`| 跳过原因 | ${JSON.stringify(c.skipped)} |`);
  L.push('');
  L.push('## 三、绩效（可成交子集，1 日持有=信号日收盘）');
  L.push('');
  L.push('| 分组 | n | 胜率% | 均值% | 中位% | 盈亏比 | 最大回撤% |');
  L.push('|---|---|---|---|---|---|---|');
  L.push(statRow(p.all));
  L.push(statRow(p.ok));
  L.push(statRow(p.weak));
  L.push(statRow(p.invalid));
  L.push('');
  L.push('## 四、分档区分度与显著性');
  L.push('');
  L.push('| 指标 | 值 |');
  L.push('|---|---|');
  L.push(`| 按日聚类 t（全部） | ${p.clusterT.all}（${p.clusterT.nDaysAll} 日） |`);
  L.push(`| 按日聚类 t（ok 档） | ${p.clusterT.ok ?? '-'}（${p.clusterT.nDaysOk} 日） |`);
  L.push(`| 按日聚类 t（invalid 档） | ${p.clusterT.invalid ?? '-'}（${p.clusterT.nDaysInvalid} 日） |`);
  L.push(`| ok 日均 | ${num(p.tierSpread.okMean, 3)}（${p.tierSpread.okDays} 日） |`);
  L.push(`| invalid 日均 | ${num(p.tierSpread.invalidMean, 3)}（${p.tierSpread.invalidDays} 日） |`);
  L.push(`| 同日配对差（ok − invalid） | ${num(p.tierSpread.pairedMeanDiff, 3)}，t=${p.tierSpread.pairedT ?? '-'}（${p.tierSpread.pairedDays} 对） |`);
  if (p.bootstrap) {
    L.push(`| 自助法 全部 | 均值 ${num(p.bootstrap.all.mean, 3)}%，95%CI [${num(p.bootstrap.all.ci[0], 3)}, ${num(p.bootstrap.all.ci[1], 3)}]，p=${p.bootstrap.all.p} |`);
    if (p.bootstrap.ok) L.push(`| 自助法 ok 档 | 均值 ${num(p.bootstrap.ok.mean, 3)}%，95%CI [${num(p.bootstrap.ok.ci[0], 3)}, ${num(p.bootstrap.ok.ci[1], 3)}]，p=${p.bootstrap.ok.p} |`);
  }
  L.push('');
  L.push('## 四之二、分档 × 持有期（**必读：当日与 3/5 日方向相反**）');
  L.push('');
  L.push('入场价 = 计划夜收盘 × (1 + 09:35涨幅)。「当日」= 09:35 买入 → 当日收盘。');
  L.push('');
  L.push('| 分档 | n | 当日均% | 当日胜率% | 3日均% | 3日胜率% | 5日均% | 5日胜率% |');
  L.push('|---|---|---|---|---|---|---|---|');
  for (const x of p.byStatusHorizon || []) {
    L.push(`| ${x.status} | ${x.n} | ${num(x.ret1, 3)} | ${num(x.win1, 1)} | ${num(x.ret3, 3)} | ${num(x.win3, 1)} | ${num(x.ret5, 3)} | ${num(x.win5, 1)} |`);
  }
  L.push('');
  L.push('**读法**：若「当日」列上 ok 档低于 invalid 档，说明从 09:35 那一刻的价格买进去会被日内反转吃掉 ——');
  L.push('问题在**买入时点**，不在判据方向（判据在 3/5 日上方向通常仍正确）。');
  L.push('本仓库既有结论同源：`v11/strategy/block.js:5-7` 记录 A 股 T+1 下的强日内反转。');
  L.push('显著性见第四节：若 ok−invalid 的配对 t 不显著，则该分档只能作**描述性标签**（用于核对是否按计划执行），不可作预测信号。');
  L.push('');
  L.push('## 五、按年');
  L.push('');
  L.push('| 年份 | n | 胜率% | 均值% | 中位% | 盈亏比 | 最大回撤% |');
  L.push('|---|---|---|---|---|---|---|');
  for (const y of p.byYear) L.push(statRow(y));
  L.push('');
  L.push('## 六、按计划类型');
  L.push('');
  L.push('| 类型 | n | 胜率% | 均值% | 中位% | 盈亏比 | 最大回撤% |');
  L.push('|---|---|---|---|---|---|---|');
  for (const y of p.byPlanType) L.push(statRow(y));
  L.push('');
  L.push('## 七、口径与限制');
  L.push('');
  L.push('- 入场价 = `前收 × (1 + 09:35涨幅)`，前收取自腾讯日线；与 V11 回测引擎同一口径。');
  L.push('- **可成交子集**：09:35 已封板的标的按涨停价成交是纸上成交，主表已剔除，`pooled.picksTradable` 给出剔除后笔数。');
  L.push('- `kline-cache.json` 是**按股截取的最后约 640 根**日线，早期标的可能无 K 线 → 该标的 `dataQuality.noKline=true`、`openGapPct=null`，分档时「站上开盘价」子条件按未知处理（不判负）。');
  L.push('- `dataQuality.deltaDegenerate`：09:33 与 09:35 的涨幅完全相同（数据源快照重复），该日 delta 无信息量。');
  L.push('- 板块层从未被证明有 1~20 日尺度的选股能力（见 `docs/V11构建与验证报告.html`），故本报告不主张超额收益，验收看**分档区分度与回撤**。');
  L.push('- 四案例是为回归约束而选定的固定样本，存在过拟合风险；参数调优应基于本报告的全样本，而非四案例。');
  L.push('');
  L.push('## 八、按日明细');
  L.push('');
  L.push('| 计划夜 | 计划指向 | 板块候选 | 计划板块 | 标的 | ok | weak | invalid | nodata | 日均收益% |');
  L.push('|---|---|---|---|---|---|---|---|---|---|');
  for (const d of res.days) {
    if (!d.nPicks) continue;
    L.push(`| ${d.sourceDate} | ${d.planDate} | ${d.cands} | ${d.blocks} | ${d.nPicks} | ${d.counts.ok} | ${d.counts.weak} | ${d.counts.invalid} | ${d.counts.nodata} | ${num(d.ret1, 3)} |`);
  }
  L.push('');
  return L.join('\n');
}

function writeReport(res, outDir) {
  const dir = outDir || OUTDIR;
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const jsonPath = path.join(dir, 'plan-replay.json');
  const mdPath = path.join(dir, 'plan-replay.md');
  fs.writeFileSync(jsonPath, JSON.stringify(res, null, 2), 'utf8');
  fs.writeFileSync(mdPath, toMarkdown(res), 'utf8');
  return { jsonPath, mdPath };
}

module.exports = { writeReport, toMarkdown, OUTDIR };
