/**
 * 启动入口：自动关闭旧进程 → 检测问财登录态 → 启动浏览器代理服务
 * 用法:
 *   node start.js          # 有 cookie 直接启动，否则尝试调用登录模块
 *   node start.js --login  # 强制重新执行登录流程
 */
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

// 自动关闭旧进程
try {
  const out = execSync('netstat -ano | find ":3001" | find "LISTENING"', { encoding: 'utf8', timeout: 3000 });
  const pid = out.trim().split(/\s+/).pop();
  if (pid) {
    execSync(`taskkill /f /pid ${pid}`, { timeout: 3000 });
    console.log('Closed old process on :3001');
  }
} catch {}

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
