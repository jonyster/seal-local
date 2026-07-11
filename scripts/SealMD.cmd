@echo off
rem SealMD for Windows  double-click to open the local review hub in your browser.
rem Scans %USERPROFILE%\Documents by default; pass a folder as the first argument
rem (or drag a folder onto this file). Needs Node 18+ (https://nodejs.org).
rem The hub lives in THIS console window  closing it stops SealMD and every
rem review page it opened. Loopback only (127.0.0.1); nothing leaves this PC.
where node >nul 2>nul || (
  echo SealMD needs Node 18 or newer  install it from https://nodejs.org and run this again.
  pause
  exit /b 1
)
set "ROOT=%~1"
if "%ROOT%"=="" set "ROOT=%USERPROFILE%\Documents"
title SealMD - %ROOT%
node "%~dp0..\skills\seal-review\scripts\seal.mjs" gallery "%ROOT%" --serve --port 4400 --open
rem Keep the window open on failure so the error is readable, not a flash.
pause
