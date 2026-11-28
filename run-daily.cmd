@echo off
rem JS SPEC // DAILY LOG - what the scheduled task runs (you can double-click it too).
rem Finds Node even when it isn't on PATH, runs daily.mjs, and keeps the output of the last run
rem in data\last-output.txt.
setlocal
cd /d "%~dp0"
set "NODE="
for %%N in (node.exe) do set "NODE=%%~$PATH:N"
if not defined NODE if exist "C:\Program Files\nodejs\node.exe" set "NODE=C:\Program Files\nodejs\node.exe"
if not defined NODE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE (
  echo Node.js was not found. Install Node.js 22 or newer from https://nodejs.org/
  exit /b 2
)
if not exist data mkdir data
"%NODE%" daily.mjs %* > data\last-output.txt 2>&1
set "CODE=%ERRORLEVEL%"
type data\last-output.txt
exit /b %CODE%
