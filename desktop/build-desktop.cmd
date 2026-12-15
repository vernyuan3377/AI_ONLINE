@echo off
setlocal
echo [AI Online] Preparing to build AIOnlineControl.exe ...
tasklist /FI "IMAGENAME eq AIOnlineControl.exe" 2>NUL | find /I "AIOnlineControl.exe" >NUL
if %errorlevel%==0 (
  echo [WARN] AIOnlineControl.exe is currently running. Please close it before overwriting, or press Ctrl+C to cancel.
  pause
)

set CSC_EXE=%SystemRoot%\Microsoft.NET\Framework64\v4.0.30319\csc.exe
if not exist "%CSC_EXE%" (
  echo [ERROR] Cannot find .NET C# compiler at "%CSC_EXE%"
  exit /b 1
)

"%CSC_EXE%" /nologo /target:winexe /optimize+ /utf8output /codepage:65001 /win32manifest:"%~dp0app.manifest" /out:"%~dp0..\AIOnlineControl.exe" /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.Management.dll /r:System.Web.Extensions.dll "%~dp0Program.cs" "%~dp0LogTail.cs" "%~dp0DaemonProcess.cs"
if %errorlevel% neq 0 (
  echo [ERROR] Build failed with exit code %errorlevel%.
  exit /b %errorlevel%
)

echo [OK] Successfully built "%~dp0..\AIOnlineControl.exe"
endlocal
