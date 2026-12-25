@echo off
chcp 65001 >nul
cd /d "%~dp0"
title 局域网模型网关

where node >nul 2>nul
if errorlevel 1 goto nonode

node q4代理.js %*
echo.
echo 网关已退出。按任意键关闭窗口。
pause
exit /b 0

:nonode
echo.
echo  没找到 Node.js。请先安装：https://nodejs.org/zh-cn
echo  或运行：winget install OpenJS.NodeJS.LTS
echo  装完关掉这个窗口，再重新双击本文件。
echo.
pause
exit /b 1
