@echo off
chcp 65001 >nul
cd /d "%~dp0."
node q4-proxy.js
pause
