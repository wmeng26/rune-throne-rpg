@echo off
rem ============================================================
rem  同步仓库.cmd —— 双击即同步本地与 GitHub 云端仓库
rem  实际逻辑在 tools\sync_repo.sh，这里只负责找到 Git Bash 并传参
rem  也可以在本窗口带参数用，例如：
rem      同步仓库.cmd --status
rem      同步仓库.cmd -m "feat: 说明"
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
  echo [错误] 没找到 Git Bash，请先安装 Git for Windows。
  pause
  exit /b 1
)
if not exist "%SCRIPT%" (
  echo [错误] 缺少 %SCRIPT%
  pause
  exit /b 1
)

"%BASH%" "%SCRIPT%" %*
set "CODE=%ERRORLEVEL%"

if "%~1"=="" (
  echo.
  echo 按任意键关闭窗口…
  pause >nul
)
exit /b %CODE%