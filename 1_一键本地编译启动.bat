@echo off
chcp 65001 >nul
set "CSC=C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if not exist "%CSC%" (
    echo [Error] .NET Framework 4.x csc.exe not found.
    pause
    exit /b 1
)
set "APPDIR=%LOCALAPPDATA%\SiiPhotoStudio_App"
if not exist "%APPDIR%" mkdir "%APPDIR%"
taskkill /f /im "萨传修图水印助手.exe" >nul 2>nul && ping -n 2 127.0.0.1 >nul
echo Building SiiPhotoStudio to %APPDIR% ...
copy /y "%~dp0src\app.ico" "%APPDIR%\app.ico" >nul
pushd "%~dp0src"
"%CSC%" /nologo /unsafe /platform:x64 /target:winexe /optimize+ /r:System.Web.Extensions.dll /win32icon:app.ico /resource:ui_v4.html,ui.html /resource:clean_wm_white.png,wm_white.png /resource:clean_wm_black.png,wm_black.png /resource:clean_wm_white_simple.png,wm_white_simple.png /resource:clean_wm_black_simple.png,wm_black_simple.png /out:"%APPDIR%\萨传修图水印助手.exe" SiiPhotoStudioV4.cs
set "ERR=%errorlevel%"
popd
if not "%ERR%"=="0" (
    echo [Failed] Build error code: %ERR%
    pause
    exit /b %ERR%
)
powershell -NoProfile -Command "$ws=New-Object -ComObject WScript.Shell; $desk=[Environment]::GetFolderPath('Desktop'); foreach($p in @((Join-Path $desk '萨传修图水印助手.lnk'),'%~dp0萨传修图水印助手.lnk')){ if(Test-Path $p){ Remove-Item $p -Force }; $sc=$ws.CreateShortcut($p); $sc.TargetPath='%APPDIR%\萨传修图水印助手.exe'; $sc.WorkingDirectory='%APPDIR%'; $sc.IconLocation='%APPDIR%\app.ico,0'; $sc.Save() }" >nul 2>nul
echo [OK] Installed to: "%APPDIR%\萨传修图水印助手.exe"
echo [OK] Created Desktop shortcut with icon: 萨传修图水印助手.lnk
start "" "%APPDIR%\萨传修图水印助手.exe"
