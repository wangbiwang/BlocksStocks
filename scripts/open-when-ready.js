/**
 * 等待 BlocksStocks 服务健康后再打开浏览器。
 * 仅由 start.bat 在后台调用；设置 BLOCKSSTOCKS_NO_BROWSER 可跳过。
 */
const http = require('node:http');
const { exec } = require('node:child_process');

const BASE_URL = 'http://localhost:3001';
const DEADLINE = Date.now() + 120000;

function retrySoon() {
  if (Date.now() < DEADLINE) setTimeout(poll, 1000);
}

function openBrowser() {
  exec(`start "" "${BASE_URL}"`, { shell: 'cmd.exe', windowsHide: true });
}

function poll() {
  let settled = false;
  const next = () => {
    if (settled) return;
    settled = true;
    retrySoon();
  };

  const req = http.get(`${BASE_URL}/api/health`, { timeout: 2000 }, (res) => {
    res.resume();
    if (res.statusCode === 200) {
      if (settled) return;
      settled = true;
      openBrowser();
      return;
    }
    next();
  });
  req.on('timeout', () => {
    req.destroy();
    next();
  });
  req.on('error', next);
}

setTimeout(poll, 1500);
