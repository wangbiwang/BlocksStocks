/**
 * V9 盘前计划层 —— 线上链路四案例离线回归
 *
 * 用法：node v9/test-plan-cases.js
 *
 * 目的：断言**浏览器侧判据**（v9/js/plan.js 的 PlanCore）与 **Node 侧判据**
 *      （v11/plan/*）在四个历史案例上给出同样的结果（4/4 命中）。
 *
 * 做法：不联网，用 v8/cache 的个股查询原始响应，喂给与浏览器完全相同的
 *      `handleRate` → `PlanCore.buildBlockBucket` → `assemblePlan` 链路。
 *
 * ⚠ 取数口径（踩过的坑，记录下来避免复发）：
 *   `资金流向[pd1]` / `dde大单净额[pd1]` 这两列**只出现在信号日目录**
 *   （v8/cache/{planDate}/stock/...），因为产出它们的问句是
 *   `${td} 09:35涨跌幅降序;${pd1}涨跌幅资金流向大单净额;...`。
 *   计划夜目录（v8/cache/{sourceDate}/stock/...）里只有涨跌幅/均线/MACD 那几问，缺资金列。
 *   因此本脚本同时扫描两个日期目录，并对「含 pd1 锚定 dde 列」的文件优先。
 *
 * ⚠ 多文件按 code 做「列并集」合并。浏览器一次查询只会拿到一份响应；
 *   这里是离线重建，列并集覆盖了多次查询的字段，口径已在报告中标注。
 *   行内可能带 td 09:35 列 —— PlanCore 只读 pd1 槽位，且 assemblePlan 内置无前视断言。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');

/* ---------- 1. 载入 strategy.js 的 handleRate（与浏览器同一份实现） ---------- */
const sandbox = {};
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'v9', 'js', 'strategy.js'), 'utf8'), sandbox);
globalThis.handleRate = sandbox.handleRate;
if (typeof globalThis.handleRate !== 'function') {
  console.error('无法从 v9/js/strategy.js 取到 handleRate');
  process.exit(1);
}

/* ---------- 2. 载入浏览器侧 PlanCore ---------- */
require(path.join(ROOT, 'v9', 'js', 'plan.js'));
const PlanCore = globalThis.PlanCore;
if (!PlanCore) { console.error('v9/js/plan.js 未导出 PlanCore'); process.exit(1); }

/* ---------- 3. 数据 ---------- */
const jread = (p) => JSON.parse(fs.readFileSync(path.join(ROOT, p), 'utf8'));
const blockPanel = jread('v11/data/block-panel.json');
const members = jread('v11/data/members.json'.replace('members', 'block-members'));
const cases = require(path.join(ROOT, 'v11', 'plan', 'cases.js')).CASES;

const dates = blockPanel.dates;
const prevOf = (d) => { const i = dates.indexOf(d); return i >= 1 ? dates[i - 1] : null; };
const nextOf = (d) => { const i = dates.indexOf(d); return i >= 0 && i + 1 < dates.length ? dates[i + 1] : null; };

function loadRows(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return j?._raw?.data?.answer?.[0]?.txt?.[0]?.content?.components?.[0]?.data?.datas || [];
  } catch (e) { return []; }
}

function matchFolders(dateDir, blockType, blockName) {
  const base = path.join(ROOT, 'v8', 'cache', dateDir, 'stock');
  if (!fs.existsSync(base)) return [];
  const norm = (s) => String(s || '').replace(/[^0-9a-zA-Z\u4e00-\u9fff]/g, '').toLowerCase();
  const want = norm(blockName);
  return fs.readdirSync(base)
    .filter((f) => {
      const dash = f.indexOf('-');
      if (dash < 0) return false;
      if (f.slice(0, dash) !== blockType) return false;
      const n = norm(f.slice(dash + 1));
      return n === want || n.startsWith(want) || want.startsWith(n);
    })
    .map((f) => path.join(base, f));
}

/**
 * 采集某个 (sourceDate, planDate, block) 的全部缓存行
 * @returns {{rows:Array, byCode:Map, stats:object}}
 */
function loadCachedRows(sourceDate, planDate, blockType, blockName) {
  const dirs = [];
  if (planDate) dirs.push({ d: planDate, tag: 'signalDay' });
  dirs.push({ d: sourceDate, tag: 'planNight' });

  const rowsAll = [];
  const stats = { files: 0, filesWithDde: 0, filesWithMv: 0, rowsRaw: 0, dirs: [] };
  for (const { d, tag } of dirs) {
    const folders = matchFolders(d, blockType, blockName);
    let n = 0;
    for (const dir of folders) {
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith('.json')) continue;
        const rows = loadRows(path.join(dir, f));
        if (!rows.length) continue;
        stats.files++;
        n++;
        stats.rowsRaw += rows.length;
        const probe = rows[0] || {};
        const hasDde = probe[`dde大单净额[${sourceDate}]`] !== undefined;
        const hasMv = probe[`a股市值(不含限售股)[${sourceDate}]`] !== undefined;
        if (hasDde) stats.filesWithDde++;
        if (hasMv) stats.filesWithMv++;
        rowsAll.push({ file: path.join(d, path.basename(dir), f), tag, hasDde, hasMv, rows });
      }
    }
    stats.dirs.push(`${d}(${tag}):${n} 文件`);
  }

  /* 列并集合并：先合并含 pd1 锚定 dde 的文件（真正的那一问），再叠加其余文件补市场排名等列 */
  rowsAll.sort((a, b) => (b.hasDde ? 1 : 0) - (a.hasDde ? 1 : 0));
  const byCode = new Map();
  for (const { rows, hasDde } of rowsAll) {
    for (const row of rows) {
      const code = row['code'] || row['股票代码'];
      if (!code) continue;
      /* 锚定校验：必须有计划夜当日的前复权涨跌幅列，否则 handleRate 会把昨日涨幅读成 0 */
      if (row[`涨跌幅:前复权[${sourceDate}]`] === undefined) continue;
      const cur = byCode.get(code);
      if (!cur) byCode.set(code, Object.assign({ __hasDde: hasDde }, row));
      else {
        for (const k of Object.keys(row)) if (cur[k] === undefined) cur[k] = row[k];
        if (hasDde) cur.__hasDde = true;
      }
    }
  }
  return { rows: [...byCode.values()], byCode, stats };
}

/** 板块元信息（线上由板块探针给出；离线从 block-panel 取同一批字段） */
function blockMetaOf(blockName, sourceDate) {
  for (const code of Object.keys(blockPanel.blocks)) {
    const b = blockPanel.blocks[code];
    if (b.name !== blockName) continue;
    const s = b.series[sourceDate] || {};
    return {
      code, name: b.name, type: b.type,
      chg: Number.isFinite(Number(s.chg)) ? Number(s.chg) : null,
      zt: Number.isFinite(Number(s.zt)) ? Number(s.zt) : 0,
      dde: Number.isFinite(Number(s.dde)) ? Number(s.dde) : null,
      flow: Number.isFinite(Number(s.flow)) ? Number(s.flow) : null,
      rank: Number.isFinite(Number(s.rank)) ? Number(s.rank) : null,
      rankBase: Number.isFinite(Number(s.rankBase)) ? Number(s.rankBase) : null,
      viaSuperHot: false,
    };
  }
  return null;
}

/* ---------- 4. 跑四案例 ---------- */
const cfg = PlanCore.PLAN_CFG;
let pass = 0, ran = 0;
const rows = [];

console.log('=== 线上链路四案例回归（离线，使用 v8/cache 原始响应）===\n');
for (const c of cases) {
  const planDate = nextOf(c.sourceDate);
  const md = (members.byDate || {})[c.sourceDate] || {};
  const memberList = md[c.block];
  const cached = loadCachedRows(c.sourceDate, planDate, c.blockType, c.block);
  const meta = blockMetaOf(c.block, c.sourceDate);

  const info = {
    name: c.name, code: c.code, sourceDate: c.sourceDate, planDate,
    cacheFiles: cached.stats.files, cacheRows: cached.rows.length,
    filesWithDde: cached.stats.filesWithDde, dirs: cached.stats.dirs,
    members: memberList ? memberList.length : 0,
    picks: [], hit: false, rankInBlock: null, planType: null, lookahead: 0, scanned: 0,
    mvCovered: 0, note: '',
  };

  if (!cached.rows.length || !meta) {
    info.note = '无可用缓存行';
    rows.push(info);
    console.log(`  SKIP ${c.name}：${info.note}`);
    continue;
  }

  const evalDates = {
    td: c.sourceDate, pd1: c.sourceDate,
    pd2: prevOf(c.sourceDate),
    pd3: prevOf(prevOf(c.sourceDate)),
    pd4: null, nd1: planDate,
  };
  const bucket = PlanCore.buildBlockBucket(cached.rows, c.sourceDate, evalDates, cfg, meta);
  info.mvCovered = Math.round((bucket.picks.length || 0));
  const plan = PlanCore.assemblePlan([bucket], c.sourceDate, planDate, cfg, {
    blocksCandidates: 1, blocksProbed: 1, warnings: [],
  });

  const pick = plan.picks.find((p) => p.code === c.code || PlanCore.stripPrefix(p.code) === c.plainCode);
  info.picks = plan.picks.map((p) => `${p.code}/${p.name}/${p.planType}/r${p.rankInBlock}${p.mv == null ? '/mv缺失' : ''}`);
  info.hit = !!pick;
  if (pick) { info.rankInBlock = pick.rankInBlock; info.planType = pick.planType; }
  info.lookahead = PlanCore.findLookahead(plan, planDate).length;
  info.scanned = bucket.scanned;
  rows.push(info);
  ran++;
  if (info.hit) pass++;

  console.log(`  ${info.hit ? 'HIT ' : 'MISS'} ${c.name.padEnd(5)} 计划夜 ${c.sourceDate} → ${planDate}`);
  console.log(`        缓存 ${cached.stats.files} 文件 / ${info.cacheRows} 行（含 dde 锚定 ${cached.stats.filesWithDde} 文件；${cached.stats.dirs.join(' , ')}）`);
  console.log(`        扫描 ${bucket.scanned}（成员 ${info.members}）  合格 ${bucket.picks.length}  无前视违规 ${info.lookahead}`);
  console.log(`        计划标的：${info.picks.join(' ; ') || '(空)'}`);
  if (!info.hit) {
    const dropped = bucket.dropped.slice(0, 6).map((d) => `${d.code}(${d.reason}${
      d.checks ? ':' + Object.keys(d.checks).filter((k) => k !== '__forbiddenOk' && !d.checks[k]).join('+') : ''})`);
    console.log(`        被剔除前 6：${dropped.join(' , ')}`);
  }
}

/* ---------- 4b. 刚收盘场景：次一交易日尚不可知（planDate = null）----------
   这是线上最主要的使用时点（收盘后当晚做计划）。交易日历里没有"明天"，
   因此计划必须能在 planDate 未知的情况下产出与保存（文件按计划夜命名）。
   该场景曾因"用 planDate 命名文件 + 无 planDate 直接报错"而在页面上无法执行。 */
console.log('\n=== 刚收盘场景（planDate 未知）===');
const closeScene = { ok: false, reasons: [] };
{
  const c = cases[0];
  const cached = loadCachedRows(c.sourceDate, c.planDate, c.blockType, c.block);
  const meta = blockMetaOf(c.block, c.sourceDate);
  const evalDates = {
    td: c.sourceDate, pd1: c.sourceDate,
    pd2: prevOf(c.sourceDate), pd3: prevOf(prevOf(c.sourceDate)), pd4: null, nd1: null,
  };
  try {
    const bucket = PlanCore.buildBlockBucket(cached.rows, c.sourceDate, evalDates, cfg, meta);
    const plan = PlanCore.assemblePlan([bucket], c.sourceDate, null, cfg, {
      warnings: ['planDate-unknown：计划夜刚收盘，次一交易日尚不可知；文件按计划夜命名'],
    });
    if (plan.planDate !== null) closeScene.reasons.push('planDate 应为 null，实际=' + plan.planDate);
    if (plan.sourceDate !== c.sourceDate) closeScene.reasons.push('sourceDate 不符');
    if (plan.meta.planDateKnown !== false) closeScene.reasons.push('meta.planDateKnown 应为 false');
    if (plan.noLookahead !== true) closeScene.reasons.push('noLookahead 应为 true');
    if (PlanCore.findLookahead(plan, plan.sourceDate).length) closeScene.reasons.push('以计划夜为界仍有前视违规');
    /* 问财返回的 code 是不带 sh/sz 前缀的纯数字，需归一后再比（与上面主循环同一口径） */
    const hit = plan.picks.some((p) => p.code === c.code || PlanCore.stripPrefix(p.code) === c.plainCode);
    if (!hit) closeScene.reasons.push(c.name + ' 在 planDate 未知时未被命中');
    closeScene.ok = closeScene.reasons.length === 0;
    console.log(`  ${closeScene.ok ? '✓' : '✗'} planDate=null 可产出计划：标的 ${plan.picks.length}，` +
      `noLookahead ${plan.noLookahead}，planDateKnown ${plan.meta.planDateKnown}，${c.name} 命中 ${hit}`);
  } catch (e) {
    closeScene.reasons.push('抛出异常: ' + e.message);
    console.log('  ✗ planDate=null 时抛异常：' + e.message);
  }
  for (const r of closeScene.reasons) console.log('      - ' + r);
}

/* ---------- 4c. 日期归一与问句长度 ----------
   线上实证故障：el-date-picker 的 v-model 是 Date 对象，被直接拼进问句后
   单个日期占 47 字符（"Thu Oct 08 2026 00:00:00 GMT+0800 (中国标准时间)"），
   问财直接拒绝：免费版question字段长度过长。 */
console.log('\n=== 日期归一与问句长度 ===');
const dateIssues = [];
{
  const date8 = PlanCore.toDate8(new Date(2026, 9, 8));   // 本地时间 2026-10-08，避免时区影响
  if (date8 !== '20261008') dateIssues.push(`Date 对象未归一：${date8}`);
  if (PlanCore.toDate8('20261008') !== '20261008') dateIssues.push('已是 YYYYMMDD 的字符串被改动');
  if (PlanCore.toDate8('2026-10-08') !== '20261008') dateIssues.push('YYYY-MM-DD 字符串未归一');
  if (PlanCore.toDate8(null) !== null) dateIssues.push('null 应返回 null');
  if (PlanCore.toDate8('') !== null) dateIssues.push('空串应返回 null');
  if (!/^\d{8}$/.test(PlanCore.toDate8(new Date()) || '')) dateIssues.push('new Date() 未归一');

  require(path.join(ROOT, 'v9', 'js', 'strategy-preselect.js'));
  if (!globalThis.Preselect) {
    dateIssues.push('strategy-preselect.js 未导出 Preselect，无法校验问句');
  } else {
    const dt = { td: '20261008', pd1: '20261008', pd2: '20261007', pd3: '20261006', pd4: '20260930', nd1: '20261009' };
    const groups = [
      ['block-行业', PlanCore.blockQuestions('block-行业', dt)],
      ['block-概念', PlanCore.blockQuestions('block-概念', dt)],
      ['stock', PlanCore.stockPlanQuestions('行业', '电池', dt)],
    ];
    for (const [tag, qs] of groups) {
      qs.forEach((q, i) => {
        if (/GMT|中国标准时间|星期/.test(q)) dateIssues.push(`${tag}[${i}] 问句里含 Date 对象文本`);
        if (q.indexOf(dt.pd1) < 0) dateIssues.push(`${tag}[${i}] 问句不含计划夜日期`);
        if (q.length > 250) dateIssues.push(`${tag}[${i}] 问句过长 ${q.length} 字符（问财限制约 251）`);
      });
      const max = Math.max(...qs.map((q) => q.length));
      console.log(`  ${tag.padEnd(10)} ${qs.length} 条问句，最长 ${max} 字符${max > 250 ? '  ✗ 超出限制' : '  ✓'}`);
    }
  }
  for (const r of dateIssues) console.log('      - ' + r);
}

/* ---------- 5. 与 Node 侧交叉核对 ---------- */
console.log('\n=== 与 Node 侧（v11/plan）交叉核对 ===');
const B = require(path.join(ROOT, 'v11', 'plan', 'build.js'));
const env = B.getEnv();
let crossOk = 0;
for (const c of cases) {
  const plan = B.buildPlan(c.sourceDate, undefined, env);
  const hit = plan.picks.some((p) => p.code === c.code);
  const line = rows.find((r) => r.name === c.name);
  const same = !!line && line.hit === hit;
  if (same) crossOk++;
  console.log(`  ${same ? '✓' : '✗'} ${c.name.padEnd(5)} 线上 ${line ? (line.hit ? 'HIT' : 'MISS') : 'SKIP'} / Node ${hit ? 'HIT' : 'MISS'}`);
}

console.log(`\n线上链路命中 ${pass}/${ran}（可运行 ${ran}/${cases.length}）`);
console.log(`两侧一致 ${crossOk}/${cases.length}`);

const failed = [];
if (pass !== ran) failed.push(`线上链路未全部命中：${pass}/${ran}`);
if (ran !== cases.length) failed.push(`有案例因缓存缺失未运行：${ran}/${cases.length}`);
if (crossOk !== cases.length) failed.push(`线上与 Node 侧判据不一致：${crossOk}/${cases.length}`);
if (rows.some((r) => r.lookahead)) failed.push('线上链路产生的前视违规不为 0');
if (!closeScene.ok) failed.push(`刚收盘场景（planDate=null）不通过：${closeScene.reasons.join(' / ')}`);
if (dateIssues.length) failed.push(`日期归一/问句长度不通过：${dateIssues.join(' / ')}`);

if (failed.length) {
  console.error('\n✗ 失败：');
  for (const f of failed) console.error('  - ' + f);
  process.exit(1);
}
console.log('\n✓ 线上链路与 Node 侧判据一致，四案例 4/4 命中，无前视违规，planDate 未知场景可产出计划');
