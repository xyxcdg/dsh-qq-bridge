@echo off
chcp 65001 >nul
cd /d "%~dp0"
if not exist "%~dp0logs" mkdir "%~dp0logs"
set "NODE="
if exist "%~dp0node-path.txt" for /f "usebackq delims=" %%i in ("%~dp0node-path.txt") do if not defined NODE set "NODE=%%i"
if not defined NODE for /f "delims=" %%i in ('where node 2^>nul') do if not defined NODE set "NODE=%%i"
if not defined NODE for /f "delims=" %%i in ('dir /b /s "%LOCALAPPDATA%\Microsoft\WinGet\Packages\OpenJS.NodeJS.LTS_*\node-v*-win-x64\node.exe" 2^>nul') do if not defined NODE set "NODE=%%i"
if not defined NODE (
  echo [dept-watch] node.exe not found >> "%~dp0logs\dept-watch-run.log"
  exit /b 1
)
"%NODE%" "%~dp0dept-watch.cjs" >> "%~dp0logs\dept-watch-run.log" 2>&1