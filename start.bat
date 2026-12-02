@echo off
chcp 65001 >nul
cd /d "%~dp0"
REM 缓存外置：优先使用维护者约定的外置目录；其他电脑回退到系统临时目录。
if not defined RDCOST_PYCACHE_DIR (
  if exist "D:\Codex\rd-cost-system-temp\cache\pycache" (
    set "RDCOST_PYCACHE_DIR=D:\Codex\rd-cost-system-temp\cache\pycache"
  ) else (
    set "RDCOST_PYCACHE_DIR=%TEMP%\rd-cost-system-py\pycache"
  )
)
if not exist "%RDCOST_PYCACHE_DIR%" mkdir "%RDCOST_PYCACHE_DIR%" >nul 2>nul
set "PYTHONPYCACHEPREFIX=%RDCOST_PYCACHE_DIR%"
echo Stopping previous Rd-Cost System process ...
powershell -NoProfile -Command "$procs = Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^(python|pythonw|py)\.exe$' -and $_.CommandLine -like '*app.py*' }; foreach ($p in $procs) { Stop-Process -Id $p.ProcessId -Force -Confirm:$false -ErrorAction SilentlyContinue; Write-Host ('  stopped PID ' + $p.ProcessId) }; if ($procs) { Start-Sleep -Milliseconds 800 }"
where python >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Python not found in PATH.
  echo         Please install Python 3 from https://www.python.org/ and check "Add to PATH".
  pause
  exit /b 1
)
echo Starting Rd-Cost System ...
echo The default browser will open automatically.
echo Service runs in a separate window. Close that window to stop it.
start "Rd-Cost System" /D "%~dp0" python "%~dp0app.py"
exit /b 0
