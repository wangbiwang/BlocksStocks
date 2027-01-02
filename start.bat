@echo off
chcp 65001 >nul
setlocal
title BlocksStocks

cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
    echo [错误] 未找到 Node.js，请先安装 Node.js 18 或更高版本。
    pause
    exit /b 1
)

if not exist "service\node_modules\express\index.js" (
    echo [1/2] 正在安装服务依赖，首次运行需要一些时间...
    call npm install --prefix "service"
    if errorlevel 1 (
        echo [错误] 服务依赖安装失败，请检查网络或 npm 配置。
        pause
        exit /b 1
    )
)

echo ========================================
echo   BlocksStocks 启动中
echo   页面地址: http://localhost:3001
echo   关闭窗口或按 Ctrl+C 可停止服务
echo ========================================
echo.

if not defined BLOCKSSTOCKS_NO_BROWSER (
    echo 服务就绪后会自动打开浏览器...
    start "" /b node "scripts\open-when-ready.js"
)

node start.js
set "EXIT_CODE=%ERRORLEVEL%"

if not "%EXIT_CODE%"=="0" (
    echo.
    echo [错误] 服务异常退出，错误码: %EXIT_CODE%
)

pause
exit /b %EXIT_CODE%
