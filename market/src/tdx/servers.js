"use strict";
/**
 * 通达信服务器发现：优先读取本机已安装客户端的 connect.cfg，其次用内置候选列表。
 *
 * D:\new_tdx64\connect.cfg 为 INI 文本（GBK 站点名），包含 49 台行情主站，端口均为 7709。
 */

const fs = require("node:fs");
const path = require("node:path");
const { decodeGbk } = require("./protocol");

/** 常见安装位置（含本机实测路径） */
const CANDIDATE_DIRS = [
  process.env.TDX_HOME,
  "D:/new_tdx64",
  "D:/new_tdx",
  "C:/new_tdx",
  "C:/zd_zsone",
  "D:/zd_zsone",
].filter(Boolean);

/** 内置候选（来自公开实现，作为 connect.cfg 缺失时的兜底） */
const FALLBACK_HOSTS = [
  "180.153.18.170",
  "124.71.187.122",
  "119.147.212.81",
  "115.238.56.198",
  "218.75.126.9",
  "110.41.147.114",
];

/** 定位本机通达信安装目录 */
function findTdxInstall() {
  for (const dir of CANDIDATE_DIRS) {
    try {
      const cfg = path.join(dir, "connect.cfg");
      if (fs.existsSync(cfg)) return dir;
    } catch {
      /* 目录不可读则跳过 */
    }
  }
  return null;
}

/**
 * 解析 connect.cfg，返回 [{ host, port, name }]。
 * @param {string} file connect.cfg 路径
 */
function parseConnectCfg(file) {
  const text = fs.readFileSync(file, "latin1");
  const hosts = [];
  const nameRe = /HostName(\d+)=([^\r\n]*)/g;
  let match;
  while ((match = nameRe.exec(text)) !== null) {
    const index = match[1];
    const ipMatch = text.match(new RegExp("IPAddress" + index + "=([^\\r\\n]*)"));
    const portMatch = text.match(new RegExp("Port" + index + "=([^\\r\\n]*)"));
    if (!ipMatch) continue;
    hosts.push({
      host: ipMatch[1].trim(),
      port: Number.parseInt(portMatch ? portMatch[1] : "7709", 10) || 7709,
      name: decodeGbk(Buffer.from(match[2], "latin1")).trim(),
    });
  }
  return hosts;
}

/** 本机客户端配置的服务器列表（不区分去重） */
function localHosts() {
  const dir = findTdxInstall();
  if (!dir) return [];
  try {
    return parseConnectCfg(path.join(dir, "connect.cfg"));
  } catch {
    return [];
  }
}

/**
 * 解析最终使用的服务器列表：环境变量 TDX_HOSTS > connect.cfg > 内置候选。
 * @param {{preferLocal?:boolean}} [options]
 */
function resolveTdxHosts(options = {}) {
  const envHosts = (process.env.TDX_HOSTS || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => {
      const [host, port] = item.split(":");
      return { host, port: port ? Number.parseInt(port, 10) : 7709 };
    });
  if (envHosts.length) return envHosts;

  const local = localHosts();
  if (local.length) return local;

  if (options.preferLocal) return [];
  return FALLBACK_HOSTS.map((host) => ({ host, port: 7709 }));
}

module.exports = { CANDIDATE_DIRS, FALLBACK_HOSTS, findTdxInstall, parseConnectCfg, localHosts, resolveTdxHosts };
