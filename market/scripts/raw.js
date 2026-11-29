"use strict";
/**
 * 原始报文工具（逆向/排障）：
 *   node market/scripts/raw.js <hex报文> [服务器ip] [端口]
 * 例：
 *   node market/scripts/raw.js 0c0c186c0001080008004e04000075c73301
 * 输出：请求 / 响应帧头 / 原始 body / 解压后 body 的十六进制。
 */

const { TdxClient } = require("../src/tdx/client");
const { localHosts } = require("../src/tdx/servers");

(async () => {
  const packet = process.argv[2];
  if (!packet) {
    console.error("用法: node market/scripts/raw.js <hex报文> [ip] [port]");
    process.exit(1);
  }
  const hosts = localHosts();
  const host = process.argv[3] ? { host: process.argv[3], port: Number(process.argv[4] || 7709) } : hosts[0];
  const client = new TdxClient({ hosts: host ? [host] : undefined, requestTimeout: 10000 });
  try {
    await client.connect();
    const result = await client.rawExchange(packet);
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await client.close();
  }
})();
