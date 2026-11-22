@echo off
rem ============================================================
rem  Test Case Studio - 一键启动（Windows）
rem  双击运行，或在命令行携带参数：start.bat --port 3001 --prod
rem  实际逻辑位于 scripts\start.ps1 与 scripts\launch.mjs
rem ============================================================
setlocal
cd /d "%~dp0"
where pwsh >nul 2>nul
if %errorlevel%==0 (
  pwsh -NoProfile -ExecutionPolicy Bypass -File "scripts\start.ps1" %*
) else (
  powershell -NoProfile -ExecutionPolicy Bypass -File "scripts\start.ps1" %*
)
exit /b %errorlevel%
