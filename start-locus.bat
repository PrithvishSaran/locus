@echo off
setlocal EnableExtensions
title Locus
cd /d "%~dp0"

REM Start the model server first; Locus waits for it and connects on its own. First time: run setup.bat.
REM The model address is under Settings in Locus; setting LOCUS_LLM_URL here would lock it.
if not defined LOCUS_PORT set "LOCUS_PORT=7420"
REM node:sqlite prints an experimental-feature warning on every start; it is expected.
set "NODE_OPTIONS=--disable-warning=ExperimentalWarning"

if not exist node_modules (
  echo Installing dependencies...
  call npm install || goto :fail
)
REM The build is plain JavaScript, so running it needs no compiler in memory. It is made again when the source changed.
node scripts\fresh.mjs
if errorlevel 1 (
  echo Building Locus...
  call npm run build || goto :fail
)

echo Locus: http://127.0.0.1:%LOCUS_PORT%
start "" "http://127.0.0.1:%LOCUS_PORT%"
node dist\server\main.mjs
goto :eof

:fail
echo Locus could not start.
pause
exit /b 1
