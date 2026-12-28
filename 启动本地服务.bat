@echo off
chcp 65001 >nul
title SII LAB M-5.0 - PhotoWatermarkStudio
set PORT=5050
cd /d "%~dp0"

where python >nul 2>nul
if %errorlevel%==0 (
  set PY=python
) else (
  where py >nul 2>nul
  if %errorlevel%==0 (
    set PY=py -3
  ) else (
    echo [错误] 未检测到 Python 环境，也可直接将本目录托管至 GitHub Pages 打开使用。
    pause
    exit /b 1
  )
)

echo.
echo   SII LAB M-5.0 · PhotoWatermarkStudio
echo   正在启动本地服务: http://127.0.0.1:%PORT%/
echo   按 Ctrl+C 关闭服务
echo.
start "" "http://127.0.0.1:%PORT%/"
%PY% -m http.server %PORT% --bind 127.0.0.1
