@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
set "dest=%LOCALAPPDATA%\WinDesk\NativeHost"
set "regtool=%SystemRoot%\System32\reg.exe"
for %%B in ("Google\Chrome" "Microsoft\Edge") do (
  "%regtool%" query "HKCU\Software\%%~B\NativeMessagingHosts\local.windesk.manager" /reg:32 >nul 2>nul
  if not errorlevel 1 (
    "%regtool%" delete "HKCU\Software\%%~B\NativeMessagingHosts\local.windesk.manager" /f /reg:32 >nul
    if errorlevel 1 goto failed
  )
)
for %%F in (WinDeskHost.exe host.json) do (
  if exist "%dest%\%%F" del /q "%dest%\%%F"
  if exist "%dest%\%%F" goto failed
)
if exist "%dest%\" rd "%dest%" 2>nul
if exist "%LOCALAPPDATA%\WinDesk\" rd "%LOCALAPPDATA%\WinDesk" 2>nul
echo 本机组件已移除。请在浏览器扩展管理页移除 WinDesk。
pause
exit /b 0
:failed
echo 卸载未完成。请关闭 WinDesk 管理页后重新运行本文件。
pause
exit /b 1
