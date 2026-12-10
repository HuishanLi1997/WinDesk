@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
set "dest=%LOCALAPPDATA%\WinDesk\NativeHost"
set "compiler=%SystemRoot%\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if not exist "%compiler%" set "compiler=%SystemRoot%\Microsoft.NET\Framework\v4.0.30319\csc.exe"
if not exist "%compiler%" goto missing
if not exist "%dest%\" mkdir "%dest%"
if not exist "%dest%\" goto failed
set "tempExe=%dest%\build-%RANDOM%-%RANDOM%.exe"
"%compiler%" /nologo /optimize+ /platform:anycpu /target:exe /codepage:65001 /reference:System.Management.dll /reference:System.Web.Extensions.dll /reference:Microsoft.CSharp.dll /reference:System.Windows.Forms.dll /reference:System.Drawing.dll /reference:System.Xml.dll /out:"%tempExe%" "%~dp0native\Host.cs" "%~dp0native\Creation.cs" "%~dp0native\Inventory.cs" "%~dp0native\StorageScan.cs" "%~dp0native\DeepStorage.cs"
if errorlevel 1 goto failed
move /y "%tempExe%" "%dest%\WinDeskHost.exe" >nul
if errorlevel 1 goto failed
copy /y "%~dp0native\host.json" "%dest%\host.json" >nul
if errorlevel 1 goto failed
set "regtool=%SystemRoot%\System32\reg.exe"
"%regtool%" add "HKCU\Software\Google\Chrome\NativeMessagingHosts\local.windesk.manager" /ve /t REG_SZ /d "%dest%\host.json" /f /reg:32 >nul
if errorlevel 1 goto failed
"%regtool%" add "HKCU\Software\Microsoft\Edge\NativeMessagingHosts\local.windesk.manager" /ve /t REG_SZ /d "%dest%\host.json" /f /reg:32 >nul
if errorlevel 1 goto failed
echo WinDesk 本机组件已安装到当前用户账户。
echo 请在 Edge 或 Chrome 的扩展管理页打开开发者模式，加载以下文件夹：
echo "%~dp0extension"
pause
exit /b 0
:missing
echo 找不到 Windows 的 .NET Framework 4.x 编译器。请检查 .NET Framework 4.x 是否可用。
pause
exit /b 1
:failed
if defined tempExe if exist "%tempExe%" del /q "%tempExe%"
echo 未能完成安装。请查看上方错误，关闭 WinDesk 管理页后重新运行本文件。
pause
exit /b 1
