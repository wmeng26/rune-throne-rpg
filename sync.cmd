@echo off
rem ============================================================
rem  sync.cmd - double-click to sync local repo with GitHub
rem  Real logic lives in tools\sync_repo.sh (bash).
rem  Can also be run with args from a console:
rem      sync.cmd --status
rem      sync.cmd -m "feat: ..."
rem ============================================================
setlocal
chcp 65001 >nul
set "SCRIPT=%~dp0tools\sync_repo.sh"
set "BASH="

for %%P in (
  "%ProgramFiles%\Git\bin\bash.exe"
  "%ProgramFiles(x86)%\Git\bin\bash.exe"
  "%LOCALAPPDATA%\Programs\Git\bin\bash.exe"
) do if not defined BASH if exist %%P set "BASH=%%~P"

if not defined BASH for /f "delims=" %%P in ('where bash 2^>nul') do if not defined BASH set "BASH=%%P"

if not defined BASH (
  echo [ERROR] Git Bash not found. Please install Git for Windows first.
  pause
  exit /b 1
)
if not exist "%SCRIPT%" (
  echo [ERROR] Missing %SCRIPT%
  pause
  exit /b 1
)

"%BASH%" "%SCRIPT%" %*
set "CODE=%ERRORLEVEL%"

if "%~1"=="" (
  echo.
  pause
)
exit /b %CODE%