"use strict";
/**
 * 通达信行情抓包中转（本地伪主站）。
 *
 * 用法：node scripts/relay.js [--listen 127.0.0.1:17709] [--target 110.41.147.114:7709] [--out capture/tdx-relay.log]
 * 客户端 connect.cfg 里把主站指向 127.0.0.1:17709，流量就会经过这里：
 * 双向字节 + 帧解析结果都会写进日志，用于还原新版客户端的命令字（K线/报价）。
 */

const net = require("node:net");
const fs = require("node:fs");
const path = require("node:path");

function arg(name, fallback) {
  const index = process.argv.indexOf("--" + name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}
const listen = arg("listen", "127.0.0.1:17709");
const target = arg("target", "110.41.147.114:7709");
const outFile = path.resolve(arg("out", "capture/tdx-relay.log"));
const [listenHost, listenPort] = listen.split(":");
const [targetHost, targetPort] = target.split(":");
fs.mkdirSync(path.dirname(outFile), { recursive: true });

const logStream = fs.createWriteStream(outFile, { flags: "a" });
const startedAt = Date.now();
let connectionSeq = 0;

function logLine(text) {
  logStream.write(text + "\n");
  console.log(text);
}

/** 尽力从请求头解析命令字（12 字节头，命令字在 [10:12]） */
function describe(dir, buf, connId) {
  const parts = [`[${((Date.now() - startedAt) / 1000).toFixed(3)}s] conn#${connId} ${dir} len=${buf.length}`];
  if (dir === "C>S" && buf.length >= 16) {
    const head = buf.subarray(0, 16);
    const cmd = head.readUInt16LE(10);
    parts.push(`cmd=0x${cmd.toString(16)}`);
    parts.push("head=" + head.toString("hex"));
  }
  if (dir === "S>C" && buf.length >= 16) {
    const head = buf.subarray(0, 16);
    const zipsize = head.readUInt16LE(12);
    const unzipsize = head.readUInt16LE(14);
    parts.push(`zipsize=${zipsize} unzipsize=${unzipsize}`);
    parts.push("head=" + head.toString("hex"));
  }
  const shown = buf.length > 512 ? buf.subarray(0, 512) : buf;
  parts.push(`hex=${shown.toString("hex")}${buf.length > 512 ? "…(" + buf.length + "B)" : ""}`);
  return parts.join(" ");
}

const server = net.createServer((client) => {
  const connId = ++connectionSeq;
  client.setNoDelay(true);
  const upstream = net.connect(Number(targetPort), targetHost);
  logLine(`[${((Date.now() - startedAt) / 1000).toFixed(3)}s] conn#${connId} OPEN -> ${targetHost}:${targetPort}`);

  client.on("data", (chunk) => {
    logLine(describe("C>S", chunk, connId));
    upstream.write(chunk);
  });
  upstream.on("data", (chunk) => {
    logLine(describe("S>C", chunk, connId));
    client.write(chunk);
  });
  client.on("error", () => {});
  upstream.on("error", (error) => logLine(`conn#${connId} upstream error: ${error.message}`));
  client.on("close", () => {
    logLine(`conn#${connId} closed`);
    upstream.destroy();
  });
  upstream.on("close", () => client.destroy());
});

server.listen(Number(listenPort), listenHost, () => {
  logLine(`relay listening ${listenHost}:${listenPort} -> ${targetHost}:${targetPort}, log=${outFile}`);
});
