"use strict";
/**
 * 同花顺私有 DNS（DoH）解析。
 *
 * 实测（2026-11-25，本机）：
 * - 发现服务 19414：TLSv1.3 + ALPN h2 可握手（证书 doh-east/north.123ths.com，可用安装目录里的 ca.pem 验证）；
 *   GET 返回 405，POST 缺字段返回 400 INVALID_REQUEST（请求体 schema 未公开）。
 * - 解析服务 doh.123ths.com:19453：RFC8484 DoH 可用（application/dns-message），无需鉴权。
 *   `hq.ths123.com` → 122.9.37.26 / 122.9.212.254 / 139.9.179.226 / 116.63.101.125 / 122.112.253.133。
 * - 但这些 hq 地址在本机对 443/80/9528/8443 全部 ETIMEDOUT（应只对特定网络/端口开放），
 *   所以“解析得到行情服务器”并不等于“能连上行情通道”。
 *
 * 依赖：安装目录 public/dns/{bootstrap.json,ca.pem}（缺失时退化为不校验证书）。
 */

const fs = require("node:fs");
const path = require("node:path");
const tls = require("node:tls");
const http2 = require("node:http2");
const { once } = require("node:events");

const DEFAULT_DOH_HOST = "doh.123ths.com";
const DEFAULT_DOH_PORT = 19453;
const DEFAULT_BOOTSTRAP_IPS = ["120.46.80.161", "8.133.228.23"];

/** 构造 DNS 查询报文（type: 1=A, 28=AAAA, 5=CNAME） */
function buildDnsQuery(name, type = 1) {
  const labels = String(name).replace(/\.$/, "").split(".");
  const parts = [];
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0x1234, 0); // id
  header.writeUInt16BE(0x0100, 2); // RD=1
  header.writeUInt16BE(1, 4); // QDCOUNT
  parts.push(header);
  for (const label of labels) {
    const raw = Buffer.from(label, "ascii");
    parts.push(Buffer.from([raw.length]), raw);
  }
  parts.push(Buffer.from([0]));
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(type, 0);
  tail.writeUInt16BE(1, 2);
  parts.push(tail);
  return Buffer.concat(parts);
}

function skipDnsName(buf, pos) {
  for (;;) {
    const len = buf[pos];
    if (len === 0) return pos + 1;
    if ((len & 0xc0) === 0xc0) return pos + 2;
    pos += len + 1;
  }
}

/** 解析 DNS 响应（A/AAAA/CNAME） */
function parseDnsResponse(buf) {
  if (buf.length < 12) throw new Error("DNS 响应过短");
  const rcode = buf.readUInt16BE(2) & 0x0f;
  const ancount = buf.readUInt16BE(6);
  let pos = skipDnsName(buf, 12) + 4;
  const answers = [];
  const cnames = [];
  for (let i = 0; i < ancount; i += 1) {
    pos = skipDnsName(buf, pos);
    const type = buf.readUInt16BE(pos);
    pos += 2;
    pos += 2; // class
    pos += 4; // ttl
    const rdlength = buf.readUInt16BE(pos);
    pos += 2;
    const rdata = buf.subarray(pos, pos + rdlength);
    pos += rdlength;
    if (type === 1 && rdlength === 4) answers.push(Array.from(rdata).join("."));
    else if (type === 28 && rdlength === 16) {
      const groups = [];
      for (let offset = 0; offset < 16; offset += 2) groups.push(rdata.readUInt16BE(offset).toString(16));
      answers.push(groups.join(":"));
    } else if (type === 5) cnames.push(rdata.toString("latin1"));
  }
  return { rcode, answers, cnames, ancount };
}

/** 读取安装目录里的私有 DNS 配置（bootstrap IP + CA） */
function loadDnsConfig(installDir) {
  const dnsDir = installDir ? path.join(installDir, "public", "dns") : null;
  const config = { bootstrapIPs: [...DEFAULT_BOOTSTRAP_IPS], dohHost: DEFAULT_DOH_HOST, dohPort: DEFAULT_DOH_PORT, ca: null, bootstrap: null };
  if (!dnsDir) return config;
  try {
    const bootstrap = JSON.parse(fs.readFileSync(path.join(dnsDir, "bootstrap.json"), "utf8"));
    config.bootstrap = bootstrap;
    const ips = [];
    for (const endpoint of bootstrap.bootstrapEndpoints || []) ips.push(...(endpoint.bootstrapIPs || []));
    if (ips.length) config.bootstrapIPs = ips;
  } catch {
    /* 保留默认 */
  }
  try {
    config.ca = fs.readFileSync(path.join(dnsDir, "ca.pem"), "utf8");
  } catch {
    config.ca = null;
  }
  return config;
}

/**
 * 通过同花顺私有 DoH 解析域名。
 * @param {string} name 例如 hq.ths123.com
 * @param {{installDir?:string, bootstrapIP?:string, type?:number, timeout?:number}} [options]
 * @returns {Promise<{name:string, server:string, rcode:number, answers:string[], cnames:string[]}>}
 */
async function queryThsDoh(name, options = {}) {
  const config = loadDnsConfig(options.installDir);
  const bootstrapIP = options.bootstrapIP || config.bootstrapIPs[0];
  const timeout = options.timeout ?? 6000;
  const type = options.type ?? 1;

  const socket = tls.connect({
    host: bootstrapIP,
    port: config.dohPort,
    servername: config.dohHost,
    ca: config.ca || undefined,
    ALPNProtocols: ["h2"],
    timeout,
  });
  try {
    await once(socket, "secureConnect");
  } catch (error) {
    socket.destroy();
    throw new Error(`DoH TLS 握手失败（${bootstrapIP}:${config.dohPort}）: ${error.message}`);
  }

  const client = http2.connect(`https://${config.dohHost}:${config.dohPort}`, { createConnection: () => socket });
  try {
    await once(client, "connect");
    const request = client.request({
      ":method": "POST",
      ":path": "/dns-query",
      "content-type": "application/dns-message",
      accept: "application/dns-message",
    });
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.write(buildDnsQuery(name, type));
    request.end();
    await Promise.race([once(request, "end"), once(request, "close"), new Promise((resolve) => setTimeout(resolve, timeout))]);
    const body = Buffer.concat(chunks);
    if (body.length < 12) throw new Error(`DoH 响应为空（${name}）`);
    return { name, server: `${bootstrapIP}:${config.dohPort}`, ...parseDnsResponse(body) };
  } finally {
    client.close();
  }
}

/** 批量解析（默认 hq 与公开数据域名） */
async function resolveThsEndpoints(options = {}) {
  const names = options.names || ["hq.ths123.com", "data.10jqka.com.cn", "news.10jqka.com.cn"];
  const results = [];
  for (const name of names) {
    try {
      results.push(await queryThsDoh(name, options));
    } catch (error) {
      results.push({ name, error: error.message });
    }
  }
  return results;
}

module.exports = {
  DEFAULT_DOH_HOST,
  DEFAULT_DOH_PORT,
  DEFAULT_BOOTSTRAP_IPS,
  buildDnsQuery,
  parseDnsResponse,
  loadDnsConfig,
  queryThsDoh,
  resolveThsEndpoints,
};
