"use strict";
/**
 * 连通性/能力探针：node market/scripts/probe.js
 *
 * 1) 发现本机通达信客户端与行情服务器，逐条命令探测可用性
 * 2) 发现同花顺安装与候选端点，探测可达性并给出结论
 * 3) 顺带验证同花顺 HTTP 兜底通道
 */

const { TdxClient } = require("../src/tdx/client");
const { findTdxInstall, localHosts } = require("../src/tdx/servers");
const { MARKET } = require("../src/tdx/protocol");
const { probeThs } = require("../src/ths/client");
const thsHttp = require("../src/ths/http-quote");

function fmt(item) {
  if (item.ok) return `ok   ${String(item.ms).padStart(5)}ms  ${item.size}`;
  return `FAIL ${item.code ? "[" + item.code + "] " : ""}${item.error}`;
}

(async () => {
  console.log("== 通达信 (TCP 7709) ==");
  const install = findTdxInstall();
  const hosts = localHosts();
  console.log("安装目录:", install || "未找到（使用内置候选）");
  console.log("候选服务器:", hosts.length ? `${hosts.length} 台（来自 connect.cfg）` : "内置列表");

  const client = new TdxClient({ hosts: hosts.length ? hosts : undefined, requestTimeout: 8000 });
  try {
    const startedAt = Date.now();
    await client.connect();
    console.log("已连接:", client.host, `(${Date.now() - startedAt}ms)\n`);
    const report = await client.probe();
    console.log("命令可用性:");
    for (const item of report.capability) console.log(`  ${item.name.padEnd(28)} ${fmt(item)}`);
    console.log("\n证券数量: 深市", await client.getSecurityCount(MARKET.SZ).catch(() => "-"), "沪市", await client.getSecurityCount(MARKET.SH).catch(() => "-"));
    console.log("统计:", client.stats);
  } catch (error) {
    console.error("通达信探针失败:", error.message);
    process.exitCode = 1;
  } finally {
    await client.close();
  }

  console.log("\n== 同花顺 ==");
  try {
    const ths = await probeThs({ maxEndpoints: 8 });
    console.log("安装目录:", ths.installDir || "未找到", ths.version ? `(版本 ${ths.version})` : "");
    console.log("PC 通道:", ths.pcChannel);
    console.log("端点可达性:");
    for (const item of ths.probes) {
      console.log(
        `  ${(item.host + ":" + item.port).padEnd(28)} ${item.channel.padEnd(10)} ` +
          (item.reachable ? `可达 ${item.ms}ms` : `不可达 (${item.error})`) +
          `  ← ${item.source}`
      );
    }
    if (ths.doh && ths.doh.length) {
      console.log("私有 DoH 解析:");
      for (const item of ths.doh) {
        console.log(`  ${item.name.padEnd(24)} ${item.error ? "失败: " + item.error : item.answers.join(", ")}`);
      }
    }
    if (ths.hqProbes && ths.hqProbes.length) {
      console.log("hq 地址连通性:");
      for (const item of ths.hqProbes) console.log(`  ${item.ip.padEnd(16)} ${item.reachable ? "可达" : "不可达 (" + item.error + ")"}`);
    }
    console.log("结论:", ths.conclusion);
  } catch (error) {
    console.error("同花顺探针失败:", error.message);
  }

  console.log("\n== 同花顺 HTTP 兜底 ==");
  try {
    const kline = await thsHttp.fetchDailyKline("600519");
    console.log(`日线: ${kline.name} 共 ${kline.bars.length} 条（total ${kline.total}），最新 ${kline.bars[kline.bars.length - 1]?.date} 收 ${kline.bars[kline.bars.length - 1]?.close}`);
    const minute = await thsHttp.fetchMinuteTime("600519");
    console.log(`分时: ${minute.name} 日期 ${minute.date} 共 ${minute.points.length} 点，最新价 ${minute.points[minute.points.length - 1]?.price}`);
  } catch (error) {
    console.error("HTTP 兜底失败:", error.message);
  }
})();
