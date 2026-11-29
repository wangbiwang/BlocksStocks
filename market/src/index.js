"use strict";
/**
 * BlocksStocks 行情接入层统一入口。
 *
 * 通达信（主力数据源）：
 *   const { TdxClient, Market } = require("./market/src");
 *   const client = new TdxClient();
 *   await client.connect();
 *   const minutes = await client.getMinuteTimeData(Market.SZ, "000001");
 *
 * 同花顺：
 *   - 连接/帧层：ThsClient、thsFrame（24 字节头，App 通道 mobi2.hexin.cn:9528 实测可连）
 *   - 端点发现：discoverThs()
 *   - 数据兜底：thsHttp.fetchDailyKline / fetchMinuteTime（HTTP JSONP，非 TCP）
 *
 * 详见 market/README.md。
 */

const { TdxClient } = require("./tdx/client");
const protocol = require("./tdx/protocol");
const tdxCommands = require("./tdx/commands");
const tdxServers = require("./tdx/servers");
const tdxDerived = require("./tdx/derived");
const tdxBlock = require("./tdx/block");
const tdxTaxonomy = require("./tdx/taxonomy");
const thsClient = require("./ths/client");
const thsDiscovery = require("./ths/discovery");
const thsProtocol = require("./ths/protocol");
const thsHttp = require("./ths/http-quote");
const thsDoh = require("./ths/doh");
const { TcpConnection, TcpError, isRetryable } = require("./transport/tcp-connection");

module.exports = {
  // 传输层
  TcpConnection,
  TcpError,
  isRetryable,
  // 通达信
  TdxClient,
  Market: protocol.MARKET,
  MarketName: protocol.MARKET_NAME,
  Kline: protocol.KLINE,
  KlineName: protocol.KLINE_NAME,
  Limits: protocol.LIMITS,
  tdxCommands,
  tdxServers,
  tdxDerived,
  tdxBlock,
  tdxTaxonomy,
  // 同花顺
  ThsClient: thsClient.ThsClient,
  probeThs: thsClient.probeThs,
  probeThsEndpoint: thsClient.probeEndpoint,
  discoverThs: thsDiscovery.discoverThs,
  thsFrame: thsProtocol,
  thsHttp,
  thsDoh,
};
