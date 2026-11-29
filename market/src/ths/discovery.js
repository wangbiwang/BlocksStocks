"use strict";
/**
 * 同花顺(THS) 端点发现：读取本机安装目录里的配置，汇总所有“可能可用”的 TCP 端点。
 *
 * 实测结论（本机 9.60.90.0088，2026-11）：
 * - PC 客户端行情 = 私有 DNS 发现（bootstrap IP 8.133.228.23 / 120.46.80.161:19414，
 *   `/discovery/v1/resolve-endpoints`）+ datafeed protobuf（hlib.dll）+ HDP/unifiedgw 传输（hdp.dll）。
 *   公共 DNS 解析不到这些域名，裸 TCP 主站已不存在。
 * - App 通道 `mobi2.hexin.cn:9528` 可直连（本机实测 87ms），帧格式有公开逆向资料（见 protocol.js）。
 * - `tc_config.ini` 的 lstd.ths123.com.cn:443/80 是隧道回退通道，公网无法解析。
 * - 旧版 FAQ 的裸 TCP 主站端口为 8601/8001。
 */

const fs = require("node:fs");
const path = require("node:path");

const CANDIDATE_DIRS = [
  process.env.THS_HOME,
  "D:/同花顺/同花顺",
  "C:/同花顺/同花顺",
  "D:/Program Files/同花顺/同花顺",
  "C:/Program Files/同花顺/同花顺",
  "C:/Program Files (x86)/同花顺/同花顺",
].filter(Boolean);

/** App 行情通道（公开逆向资料记录，本机实测可连） */
const APP_ENDPOINTS = [{ host: "mobi2.hexin.cn", port: 9528, source: "atomat/10jqka-API", note: "App 行情/交易通道（TCP，24 字节帧头）" }];

/** 私有 DNS 发现服务（bootstrap.json 记录） */
const DISCOVERY_FALLBACK = [
  { host: "8.133.228.23", port: 19414, source: "bootstrap.json", note: "私有 DoH 发现服务（东）" },
  { host: "120.46.80.161", port: 19414, source: "bootstrap.json", note: "私有 DoH 发现服务（北）" },
];

/** 旧版行情主站端口（官方 FAQ） */
const LEGACY_HQ_PORTS = [8601, 8001];

function findThsInstall() {
  for (const dir of CANDIDATE_DIRS) {
    try {
      if (fs.existsSync(path.join(dir, "hexin.exe"))) return dir;
    } catch {
      /* 跳过不可读目录 */
    }
  }
  return null;
}

function readText(file) {
  try {
    return fs.readFileSync(file, "latin1");
  } catch {
    return "";
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function readVersion(installDir) {
  if (!installDir) return null;
  const match = readText(path.join(installDir, "Version.ini")).match(/version=([^\r\n]+)/i);
  return match ? match[1].trim() : null;
}

function parseHostPort(value) {
  if (!value) return null;
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  const [host, port] = trimmed.split(":");
  if (!host) return null;
  return { host, port: port ? Number.parseInt(port, 10) : 443 };
}

/**
 * 汇总所有候选端点。
 * @param {string|null} installDir
 * @returns {Array<{host:string,port:number,source:string,note:string,channel:string}>}
 */
function collectEndpoints(installDir) {
  const endpoints = [];
  const seen = new Set();
  const push = (host, port, source, note, channel) => {
    if (!host) return;
    const key = `${host}:${port}`;
    if (seen.has(key)) return;
    seen.add(key);
    endpoints.push({ host, port, source, note, channel });
  };

  for (const item of APP_ENDPOINTS) push(item.host, item.port, item.source, item.note, "app");
  for (const item of DISCOVERY_FALLBACK) push(item.host, item.port, item.source, item.note, "discovery");

  if (!installDir) return endpoints;

  // hqserver.ini：用户自定义行情主站（cur_server 为空时跳过；注意 \r\n 不能被 \s* 吃掉）
  const hqserver = readText(path.join(installDir, "hqserver.ini"));
  const curServer = hqserver.match(/^[ \t]*cur_server[ \t]*=[ \t]*([^\r\n]*)/im);
  if (curServer) {
    const endpoint = parseHostPort(curServer[1]);
    if (endpoint) push(endpoint.host, endpoint.port, "hqserver.ini", "用户自定义行情主站", "legacy");
  }

  // tc_config.ini：隧道回退通道
  const tcConfig = readText(path.join(installDir, "tc_config.ini"));
  for (const match of tcConfig.matchAll(/Server\s*=\s*([^\r\n]+)/gi)) {
    const endpoint = parseHostPort(match[1]);
    if (endpoint) push(endpoint.host, endpoint.port, "tc_config.ini", "隧道回退通道（公网不可解析）", "tunnel");
  }

  // DNSTest.xml：主域名与备份 IP
  const dns = readText(path.join(installDir, "DNSTest.xml"));
  for (const match of dns.matchAll(/<host\s+main="([^"]+)"/gi)) push(match[1], 443, "DNSTest.xml", "主域名", "http");
  for (const match of dns.matchAll(/<backup-ip[^>]*>([^<]+)<\/backup-ip>/gi)) push(match[1].trim(), 443, "DNSTest.xml", "备份 IP", "http");
  for (const match of dns.matchAll(/<backup-host>([^<]+)<\/backup-host>/gi)) push(match[1].trim(), 443, "DNSTest.xml", "备份域名", "http");

  // public/dns/bootstrap.json：私有 DNS 发现服务
  const bootstrap = readJson(path.join(installDir, "public", "dns", "bootstrap.json"));
  for (const item of bootstrap?.bootstrapEndpoints || []) {
    for (const ip of item.bootstrapIPs || []) push(ip, item.port, "public/dns/bootstrap.json", item.host + " 的 bootstrap IP", "discovery");
  }

  return endpoints;
}

/** 完整发现信息（不发网络请求） */
function discoverThs() {
  const installDir = findThsInstall();
  const endpoints = collectEndpoints(installDir);
  return {
    installed: Boolean(installDir),
    installDir,
    version: readVersion(installDir),
    endpoints,
    appChannel: endpoints.filter((item) => item.channel === "app"),
    discoveryChannel: endpoints.filter((item) => item.channel === "discovery"),
    legacyPorts: LEGACY_HQ_PORTS,
    pcChannel:
      "私有 DoH 解析 → datafeed protobuf(hlib.dll) → HDP/unifiedgw 传输(hdp.dll，支持 snappy/心跳/HTTP-CONNECT 隧道)；" +
      "已无公开可直连的裸 TCP 行情主站",
    note:
      "私有 DoH（doh.123ths.com:19453）实测可用、能解析 hq.ths123.com，但 hq 地址在本机对 443 不可达；" +
      "其上还有 HDP 帧头 + protobuf 登录两层私有协议，短期难以打通。App 通道可连但业务命令待逆向；" +
      "需要立刻取数可用 src/ths/http-quote.js（d.10jqka.com.cn JSONP，已实测可用）。",
  };
}

module.exports = {
  CANDIDATE_DIRS,
  LEGACY_HQ_PORTS,
  APP_ENDPOINTS,
  DISCOVERY_FALLBACK,
  findThsInstall,
  readVersion,
  collectEndpoints,
  discoverThs,
};
