/**
 * 启动入口：自动关闭旧进程 → 检测问财登录态 → 启动浏览器代理服务
 * 用法:
 *   node start.js          # 有 cookie 直接启动，否则尝试调用登录模块
 *   node start.js --login  # 强制重新执行登录流程
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

// 自动关闭旧进程
if (process.platform === 'win32') {
  try {
    const system32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
    const netstatOut = execFileSync(path.join(system32, 'netstat.exe'), ['-ano'], { encoding: 'utf8', timeout: 3000 });
    const pids = new Set();
    for (const line of netstatOut.split(/\r?\n/)) {
      if (!/LISTENING/i.test(line) || !/:3001\s/.test(line)) continue;
      const match = line.trim().match(/\s(\d+)$/);
      if (match && Number(match[1]) !== process.pid) pids.add(match[1]);
    }
    for (const pid of pids) {
      try {
        execFileSync(path.join(system32, 'taskkill.exe'), ['/F', '/PID', pid], { stdio: 'ignore', timeout: 3000 });
        console.log(`已关闭占用 3001 端口的旧进程: ${pid}`);
      } catch {}
    }
  } catch (err) {
    console.log('检查旧服务进程失败:', err.message);
  }
}

(async () => {
  const COOKIE_FILE = path.join(__dirname, 'data', 'iwencai-cookies.json');
  const needLogin = process.argv.includes('--login') || !fs.existsSync(COOKIE_FILE);

  if (needLogin) {
    const loginModule = path.join(__dirname, 'service', 'login.js');
    if (fs.existsSync(loginModule)) {
      console.log('未检测到问财登录 cookies，先弹出登录窗口...');
      try {
        const { loginAndSaveCookies } = require(loginModule);
        const ok = await loginAndSaveCookies();
        if (!ok) console.log('登录未完成，继续启动服务（查询可能返回 401）');
      } catch (e) {
        console.error('登录失败:', e.message);
        console.log('继续启动服务（查询可能返回 401）');
      }
    } else {
      console.log('未检测到问财登录 cookies，且当前没有登录模块；继续启动服务（查询可能返回 401）');
    }
  } else {
    console.log('检测到问财登录 cookies，直接启动服务');
  }

  require('./service/browser-proxy.js');
})();
