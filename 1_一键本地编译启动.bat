@echo off
chcp 65001 >nul
set "CSC=C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if not exist "%CSC%" (
    echo [Error] .NET Framework 4.x csc.exe not found.
    pause
    exit /b 1
)
set "APPDIR=%LOCALAPPDATA%\SiiPhotoStudio_M5"
if not exist "%APPDIR%" mkdir "%APPDIR%"
taskkill /f /im "萨传修图水印助手.exe" >nul 2>nul && ping -n 2 127.0.0.1 >nul
echo Building PhotoWatermarkStudio 5.1.1 (SII LAB M-5.1) to %APPDIR% ...
copy /y "%~dp0src\app.ico" "%APPDIR%\app.ico" >nul
pushd "%~dp0"
"%CSC%" /nologo /platform:x64 /target:winexe /optimize+ /win32icon:src\app.ico ^
  /resource:index.html,index.html ^
  /resource:manifest.json,manifest.json ^
  /resource:sw.js,sw.js ^
  /resource:src\css\theme_v5.css,src/css/theme_v5.css ^
  /resource:src\css\mobile_v5.css,src/css/mobile_v5.css ^
  /resource:src\js\main.js,src/js/main.js ^
  /resource:src\js\mobile.js,src/js/mobile.js ^
  /resource:src\js\state.js,src/js/state.js ^
  /resource:src\js\gl\shaders.js,src/js/gl/shaders.js ^
  /resource:src\js\gl\gpu-engine.js,src/js/gl/gpu-engine.js ^
  /resource:src\js\engine\curve.js,src/js/engine/curve.js ^
  /resource:src\js\engine\lut-cube.js,src/js/engine/lut-cube.js ^
  /resource:src\js\engine\colormatch.js,src/js/engine/colormatch.js ^
  /resource:src\js\engine\recipes.js,src/js/engine/recipes.js ^
  /resource:src\js\engine\exif.js,src/js/engine/exif.js ^
  /resource:src\js\engine\watermark.js,src/js/engine/watermark.js ^
  /resource:src\js\engine\zip.js,src/js/engine/zip.js ^
  /resource:src\js\engine\exporter.js,src/js/engine/exporter.js ^
  /resource:src\js\engine\cull-manager.js,src/js/engine/cull-manager.js ^
  /resource:src\js\engine\proxy-manager.js,src/js/engine/proxy-manager.js ^
  /resource:src\js\workers\cull-worker.js,src/js/workers/cull-worker.js ^
  /resource:assets\watermarks\clean_wm_white.png,assets/watermarks/clean_wm_white.png ^
  /resource:assets\watermarks\clean_wm_white_simple.png,assets/watermarks/clean_wm_white_simple.png ^
  /resource:assets\watermarks\clean_wm_black.png,assets/watermarks/clean_wm_black.png ^
  /resource:assets\watermarks\clean_wm_black_simple.png,assets/watermarks/clean_wm_black_simple.png ^
  /resource:assets\demo\auditorium.jpg,assets/demo/auditorium.jpg ^
  /resource:assets\demo\campus.jpg,assets/demo/campus.jpg ^
  /resource:assets\demo\concert.jpg,assets/demo/concert.jpg ^
  /resource:assets\icons\apple-touch-icon.png,assets/icons/apple-touch-icon.png ^
  /resource:assets\icons\icon-512.png,assets/icons/icon-512.png ^
  /out:"%APPDIR%\萨传修图水印助手.exe" src\SiiPhotoStudioV5.cs
set "ERR=%errorlevel%"
popd
if not "%ERR%"=="0" (
    echo [Failed] Build error code: %ERR%
    pause
    exit /b %ERR%
)
set "PKGDIR=%~dp0"
powershell -NoProfile -Command "$ws=New-Object -ComObject WScript.Shell; $desk=[Environment]::GetFolderPath('Desktop'); $app=$env:APPDIR; $pkg=$env:PKGDIR; foreach($p in @((Join-Path $desk '萨传修图水印助手.lnk'),(Join-Path $pkg '萨传修图水印助手.lnk'))){ if(Test-Path $p){ Remove-Item $p -Force }; $sc=$ws.CreateShortcut($p); $sc.TargetPath=(Join-Path $app '萨传修图水印助手.exe'); $sc.WorkingDirectory=$app; $sc.IconLocation=(Join-Path $app 'app.ico')+',0'; $sc.Save() }" >nul 2>nul
echo [OK] Installed to: "%APPDIR%\萨传修图水印助手.exe"
echo [OK] Created Desktop shortcut with icon: 萨传修图水印助手.lnk
start "" "%APPDIR%\萨传修图水印助手.exe"
