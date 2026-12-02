@echo off
rem JS SPEC // DAILY LOG - what the scheduled task runs (you can double-click it too).
rem Finds Node even when it isn't on PATH, runs daily.mjs, then (only when it's given no options,
rem as the schedule runs it) mirror.mjs, and keeps the output of both in data\last-output.txt.
rem Exit code: daily.mjs's, or 5 if the log was fine but a mirror wasn't.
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
rem When this run started (ms since 1970), so the mirrors' time budget counts from here, not from
rem when mirror.mjs starts after the log (js-spec-idm#92).
set "JSSPEC_RUN_STARTED="
for /f "usebackq delims=" %%T in (`call "%NODE%" -e "process.stdout.write(String(Date.now()))"`) do set "JSSPEC_RUN_STARTED=%%T"
"%NODE%" daily.mjs %* > data\last-output.txt 2>&1
set "CODE=%ERRORLEVEL%"
rem Nightly local mirrors (js-spec-idm#86). Not with options like --dry-run: those are for the log.
if not "%~1"=="" goto done
echo.>> data\last-output.txt
"%NODE%" mirror.mjs >> data\last-output.txt 2>&1
if errorlevel 1 if "%CODE%"=="0" set "CODE=5"
:done
type data\last-output.txt
exit /b %CODE%
