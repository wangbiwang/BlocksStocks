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

if (failed.length) {
  console.error('\n✗ 失败：');
  for (const f of failed) console.error('  - ' + f);
  process.exit(1);
}
console.log('\n✓ 线上链路与 Node 侧判据一致，四案例 4/4 命中，无前视违规');
