@echo off
setlocal
:: ES-1254: "Allow staff phones" on or off, on this server PC. Run as administrator:  staff-phones.bat on
net session >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Right-click and choose "Run as administrator".
    exit /b 1
)
set "NODE_EXE=node"
where node >nul 2>&1 || set "NODE_EXE=C:\Program Files\nodejs\node.exe"
"%NODE_EXE%" "%~dp0staff-phones.js" %*
exit /b %errorlevel%
