@echo off
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is missing. Install Node 22 LTS or newer from https://nodejs.org, then run this again.
  pause
  exit /b 1
)
node scripts\setup.mjs %*
if not defined LOCUS_NO_PAUSE pause
