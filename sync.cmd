@echo off
setlocal enabledelayedexpansion
chcp 936 >nul
title 同步仓库

rem ============================================================
rem  sync.cmd —— 本地仓库 <-> 云端仓库（GitHub / Gitee / GitLab）同步
rem
rem  纯 Windows 批处理：双击即用，不需要 Git Bash / WSL / Python。
rem  只要装了 Git for Windows，脚本会自己去找 git.exe。
rem  放在仓库内任意位置都能用（按脚本所在目录定位仓库，与当前目录无关）。
rem  注意：本文件是 ANSI(GBK) 编码，用 VS Code 编辑请按 GB18030 保存。
rem
rem  用法：
rem    sync.cmd                  默认：先取后推，自动判断方向
rem    sync.cmd --pull           只从云端取（能快进才合并）
rem    sync.cmd --push           只把本地提交推上去
rem    sync.cmd --status         只看领先/落后几笔，不联网
rem    sync.cmd -m "说明"        先提交全部改动，再同步
rem    sync.cmd --dry-run        只演练，不真正取/推
rem    sync.cmd --allow-dirty    允许带未提交改动（仅 --pull 有效）
rem    sync.cmd --help           显示用法
rem
rem  环境变量：
rem    SYNC_ATTEMPTS  网络重试次数，默认 20
rem    SYNC_DELAY     两次重试间隔秒数，默认 4
rem    SYNC_REMOTE    远端名，默认 origin
rem    SYNC_BRANCH    分支名，默认当前分支
rem
rem  安全约定：永不 force push；历史分叉只报告不自动合并；
rem            工作区有未提交改动时默认不同步。
rem
rem  退出码：0 已同步 / 1 用法或配置错误 / 2 需人工处理（分叉等）
rem          3 有未提交改动 / 4 网络重试用尽
rem ============================================================

set "REMOTE=origin"
if not "%SYNC_REMOTE%"=="" set "REMOTE=%SYNC_REMOTE%"
set "ATTEMPTS=20"
if not "%SYNC_ATTEMPTS%"=="" set "ATTEMPTS=%SYNC_ATTEMPTS%"
set "DELAY=4"
if not "%SYNC_DELAY%"=="" set "DELAY=%SYNC_DELAY%"
rem cmd 的 shift 会连 %0 一起移位，必须先把脚本目录固定下来
set "SELFDIR=%~dp0"
set "MODE=auto"
set "DRY=0"
set "ALLOWDIRTY=0"
set "MSG="
set "AHEAD=0"
set "BEHIND=0"
set "NOTRACK=0"
set "VERIFIED=0"
set "RC=0"
set "LOG_FETCH=%TEMP%\sync_fetch_%RANDOM%%RANDOM%.log"
set "LOG_PUSH=%TEMP%\sync_push_%RANDOM%%RANDOM%.log"
set "LOG_LS=%TEMP%\sync_ls_%RANDOM%%RANDOM%.log"

rem ---------- 参数 ----------
set "HADARGS=0"
if not "%~1"=="" set "HADARGS=1"
:parse
if "%~1"=="" goto parsed
if /i "%~1"=="--pull" goto arg_pull
if /i "%~1"=="--push" goto arg_push
if /i "%~1"=="--status" goto arg_status
if /i "%~1"=="--dry-run" goto arg_dry
if /i "%~1"=="--allow-dirty" goto arg_dirty
if /i "%~1"=="-m" goto arg_msg
if /i "%~1"=="--message" goto arg_msg
if /i "%~1"=="-h" goto arg_help
if /i "%~1"=="--help" goto arg_help
goto arg_bad

:arg_pull
set "MODE=pull"
shift
goto parse
:arg_push
set "MODE=push"
shift
goto parse
:arg_status
set "MODE=status"
shift
goto parse
:arg_dry
set "DRY=1"
shift
goto parse
:arg_dirty
set "ALLOWDIRTY=1"
shift
goto parse
:arg_msg
shift
set "MSG=%~1"
shift
goto parse
:arg_help
goto usage
:arg_bad
echo [x] 未知参数：%~1
echo     用 --help 查看用法
set "RC=1"
goto cleanup

rem ---------- 环境检查 ----------
:parsed
git --version >nul 2>&1
if not errorlevel 1 goto git_ready
if exist "%ProgramFiles%\Git\cmd\git.exe" set "PATH=%ProgramFiles%\Git\cmd;%PATH%"
if exist "%ProgramFiles(x86)%\Git\cmd\git.exe" set "PATH=%ProgramFiles(x86)%\Git\cmd;%PATH%"
git --version >nul 2>&1
if errorlevel 1 goto no_git
:git_ready

cd /d "%SELFDIR%"
git rev-parse --git-dir >nul 2>&1
if errorlevel 1 goto no_repo
set "TOP=%SELFDIR%"

if defined SYNC_BRANCH set "BRANCH=%SYNC_BRANCH%"
if not defined BRANCH for /f "delims=" %%B in ('git rev-parse --abbrev-ref HEAD 2^>nul') do set "BRANCH=%%B"
if not defined BRANCH goto no_repo
if /i "%BRANCH%"=="HEAD" goto detached

git remote get-url %REMOTE% >nul 2>&1
if errorlevel 1 goto no_remote

echo [%TIME:~0,8%] 仓库：%TOP%
echo [%TIME:~0,8%] 分支：%BRANCH%    远端：%REMOTE%

rem ---------- 工作区状态 ----------
set "DIRTY=0"
for /f "delims=" %%S in ('git status --porcelain 2^>nul') do set "DIRTY=1"

if /i "%MODE%"=="status" goto mode_status

call :check_dirty
if errorlevel 1 goto run_fail

if /i "%MODE%"=="pull" goto mode_pull
if /i "%MODE%"=="push" goto mode_push

rem ---------- auto：取 → 快进 → 推 ----------
call :do_fetch
if errorlevel 1 goto run_fail
call :do_merge
if errorlevel 1 goto run_fail
call :do_push
if errorlevel 1 goto run_fail
goto summary

:mode_pull
call :do_fetch
if errorlevel 1 goto run_fail
call :do_merge
if errorlevel 1 goto run_fail
goto summary_pull

:mode_push
call :do_push
if errorlevel 1 goto run_fail
goto summary

:mode_status
call :offsets
if "%DIRTY%"=="1" goto status_dirty
echo [%TIME:~0,8%] [ok] 工作区干净
goto summary_end
:status_dirty
echo [%TIME:~0,8%] [i] 工作区有未提交改动
goto summary_end

rem ============================================================
rem  子过程
rem ============================================================

:check_dirty
if "%DIRTY%"=="0" exit /b 0
if not defined MSG goto dirty_refuse
echo [%TIME:~0,8%] 提交全部改动：%MSG%
if "%DRY%"=="1" goto dirty_dryrun
git add -A
if errorlevel 1 goto dirty_add_fail
git commit -q -m "%MSG%"
if errorlevel 1 goto dirty_commit_fail
for /f "delims=" %%H in ('git rev-parse --short HEAD') do set "SHORT=%%H"
echo [%TIME:~0,8%] [ok] 已提交 %SHORT%
exit /b 0
:dirty_dryrun
echo [%TIME:~0,8%] [i] dry-run 跳过 git add / commit
git -c core.quotepath=false status --short
exit /b 0
:dirty_add_fail
echo [x] git add 失败
exit /b 1
:dirty_commit_fail
echo [x] git commit 失败
exit /b 1
:dirty_refuse
if "%ALLOWDIRTY%"=="1" goto dirty_check_mode
echo [x] 工作区有未提交改动。用 -m "说明" 先提交，或 --allow-dirty（仅拉取时可用）
goto dirty_list
:dirty_check_mode
if /i not "%MODE%"=="pull" goto dirty_refuse_again
echo [%TIME:~0,8%] [i] 带着未提交改动继续（--allow-dirty），只做拉取
exit /b 0
:dirty_refuse_again
echo [x] --allow-dirty 只在 --pull 时可用
:dirty_list
git -c core.quotepath=false status --short
exit /b 3

:offsets
set "AHEAD=0"
set "BEHIND=0"
set "NOTRACK=0"
for /f "tokens=1,2" %%A in ('git rev-list --left-right --count "%BRANCH%...%REMOTE%/%BRANCH%" 2^>nul') do (
  set "AHEAD=%%A"
  set "BEHIND=%%B"
)
git rev-parse --verify --quiet "%REMOTE%/%BRANCH%" >nul 2>&1
if errorlevel 1 goto offsets_notrack
echo [%TIME:~0,8%] 本地领先 %AHEAD% 笔，落后 %BEHIND% 笔
exit /b 0
:offsets_notrack
set "NOTRACK=1"
echo [%TIME:~0,8%] [i] 本地还没有 %REMOTE%/%BRANCH% 的跟踪记录
exit /b 0

:do_fetch
echo [%TIME:~0,8%] 从 %REMOTE% 取最新提交…
for /f "delims=" %%H in ('git rev-parse "%REMOTE%/%BRANCH%" 2^>nul') do set "BEFORE=%%H"
if "%DRY%"=="1" goto fetch_dry
call :retry_op fetch
if errorlevel 1 exit /b %ERRORLEVEL%
for /f "delims=" %%H in ('git rev-parse "%REMOTE%/%BRANCH%" 2^>nul') do set "AFTER=%%H"
if "%BEFORE%"=="%AFTER%" goto fetch_same
echo [%TIME:~0,8%] [ok] 已更新 %REMOTE%/%BRANCH%
call :offsets
exit /b 0
:fetch_same
echo [%TIME:~0,8%] 云端没有新提交
call :offsets
exit /b 0
:fetch_dry
echo [%TIME:~0,8%] [i] dry-run 跳过 fetch
call :offsets
exit /b 0

:do_merge
if "%BEHIND%"=="0" goto merge_none
if not "%AHEAD%"=="0" goto merge_diverged
if "%DRY%"=="1" goto merge_dry
echo [%TIME:~0,8%] 快进合并 %BEHIND% 笔…
git merge --ff-only "%REMOTE%/%BRANCH%"
if errorlevel 1 goto merge_fail
echo [%TIME:~0,8%] [ok] 快进完成
exit /b 0
:merge_none
echo [%TIME:~0,8%] 本地已含云端全部提交，无需合并
exit /b 0
:merge_dry
echo [%TIME:~0,8%] [i] dry-run 跳过合并，落后 %BEHIND% 笔
exit /b 0
:merge_diverged
echo.
echo [x] 历史已分叉：本地领先 %AHEAD% 笔、落后 %BEHIND% 笔
echo     本工具不会自动合并或变基，请手工处理，例如：
echo       git pull --rebase %REMOTE% %BRANCH%
echo       git log --oneline --graph --all -20
exit /b 2
:merge_fail
echo [x] 无法快进，请检查本地改动或分支关系
exit /b 2

:do_push
call :offsets
if "%AHEAD%"=="0" goto push_none
if "%DRY%"=="1" goto push_dry
echo [%TIME:~0,8%] 推送 %AHEAD% 笔提交到 %REMOTE%/%BRANCH%…
call :retry_op push
if errorlevel 1 exit /b %ERRORLEVEL%
echo [%TIME:~0,8%] [ok] 推送完成
call :verify
exit /b 0
:push_none
echo [%TIME:~0,8%] 没有待推送的提交
call :verify
exit /b 0
:push_dry
echo [%TIME:~0,8%] [i] dry-run 将推送以下提交：
git log --pretty=format:%%h "%REMOTE%/%BRANCH%..%BRANCH%"
exit /b 0

rem ---------- 推送后核验：云端 HEAD 是否已等于本地 ----------
:verify
for /f "delims=" %%H in ('git rev-parse "%BRANCH%" 2^>nul') do set "LOCAL_SHA=%%H"
set /a VT=0
:verify_loop
set /a VT+=1
set "REMOTE_SHA="
call :retry_op lsremote
if errorlevel 1 goto verify_next
for /f "usebackq tokens=1" %%H in ("%LOG_LS%") do set "REMOTE_SHA=%%H"
if /i "%REMOTE_SHA%"=="%LOCAL_SHA%" goto verify_ok
:verify_next
echo [%TIME:~0,8%] [%VT%/6] 核验：云端 !REMOTE_SHA! 与本地 %LOCAL_SHA:~0,7% 不一致
if %VT% GEQ 6 goto verify_fail
call :sleep 3
goto verify_loop
:verify_ok
echo [%TIME:~0,8%] [ok] 核验通过：云端 %BRANCH% = %LOCAL_SHA:~0,7%
set "VERIFIED=1"
exit /b 0
:verify_fail
echo [%TIME:~0,8%] [i] 云端 HEAD 暂未收敛，稍后可跑 sync.cmd --status 复查
exit /b 0

rem ---------- 带重试的网络操作：%1 = fetch | push | lsremote ----------
:retry_op
set "OP=%~1"
set /a TRY=0
:retry_loop
set /a TRY+=1
if /i "%OP%"=="fetch" git -c http.version=HTTP/1.1 -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=20 fetch %REMOTE% %BRANCH% >"%LOG_FETCH%" 2>&1
if /i "%OP%"=="push" git -c http.version=HTTP/1.1 -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=20 push %REMOTE% %BRANCH% >"%LOG_PUSH%" 2>&1
if /i "%OP%"=="lsremote" git -c http.version=HTTP/1.1 -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=20 ls-remote %REMOTE% refs/heads/%BRANCH% >"%LOG_LS%" 2>&1
if not errorlevel 1 goto retry_ok
echo [%TIME:~0,8%] 第 %TRY%/%ATTEMPTS% 次 %OP% 失败：
if /i "%OP%"=="fetch" type "%LOG_FETCH%"
if /i "%OP%"=="push" type "%LOG_PUSH%"
if /i "%OP%"=="lsremote" type "%LOG_LS%"
if /i "%OP%"=="fetch" call :check_denied "%LOG_FETCH%"
if /i "%OP%"=="push" call :check_denied "%LOG_PUSH%"
if /i "%OP%"=="lsremote" call :check_denied "%LOG_LS%"
if errorlevel 1 exit /b 1
if %TRY% GEQ %ATTEMPTS% goto retry_fail
call :sleep %DELAY%
goto retry_loop
:retry_ok
if /i "%OP%"=="fetch" type "%LOG_FETCH%"
if /i "%OP%"=="push" type "%LOG_PUSH%"
exit /b 0
:retry_fail
echo [%TIME:~0,8%] [x] %OP% 重试 %ATTEMPTS% 次仍未连通
echo     网络间歇性中断，稍后再跑一次即可，本地提交不会丢
exit /b 4

rem 凭据/权限类错误重试没用：命中返回 1
:check_denied
findstr /i /c:"Authentication failed" /c:"Permission denied" /c:"Repository not found" /c:"non-fast-forward" "%~1" >nul 2>&1
if errorlevel 1 exit /b 0
echo [%TIME:~0,8%] [x] 被远端拒绝，重试无意义
exit /b 1

:sleep
set /a _SLEEP=%~1
if %_SLEEP% LEQ 0 exit /b 0
ping -n %_SLEEP% 127.0.0.1 >nul
exit /b 0

rem ---------- 收尾 ----------
:summary
echo.
if "%DRY%"=="1" echo [ok] dry-run 结束：没有做任何改动
if not "%DRY%"=="1" if "%VERIFIED%"=="1" echo [ok] 同步结束：%BRANCH% 与 %REMOTE% 完全一致
if not "%DRY%"=="1" if not "%VERIFIED%"=="1" echo [ok] 同步命令执行完毕；云端核验未通过，不影响提交已上传
set "RC=0"
goto cleanup

:summary_pull
echo.
echo [ok] 同步结束：%BRANCH% 已取到云端最新
set "RC=0"
goto cleanup

:summary_end
echo.
set "RC=0"
goto cleanup

:run_fail
set "RC=%ERRORLEVEL%"
goto cleanup

:no_git
echo [x] 找不到 git。请先安装 Git for Windows：https://git-scm.com/download/win
set "RC=1"
goto cleanup

:no_repo
echo [x] 当前目录不在 Git 仓库里
set "RC=1"
goto cleanup

:detached
echo [x] 当前处于游离 HEAD，请先切换到一个分支，例如：git switch main
set "RC=1"
goto cleanup

:no_remote
echo [x] 没有名为 %REMOTE% 的远端。先执行：git remote add %REMOTE% 仓库地址
set "RC=1"
goto cleanup

:usage
echo.
echo   sync.cmd                 默认：先取后推，自动判断方向
echo   sync.cmd --pull          只从云端取（能快进才合并）
echo   sync.cmd --push          只把本地提交推上去
echo   sync.cmd --status        只看领先/落后几笔，不联网
echo   sync.cmd -m "说明"       先提交全部改动，再同步
echo   sync.cmd --dry-run       只演练，不真正取/推
echo   sync.cmd --allow-dirty   允许带未提交改动（仅 --pull）
echo   sync.cmd --help          显示本说明
echo.
echo 环境变量：SYNC_ATTEMPTS(20) SYNC_DELAY(4) SYNC_REMOTE(origin) SYNC_BRANCH(当前分支)
echo 退出码：0 已同步 / 1 用法错误 / 2 需人工处理 / 3 有未提交改动 / 4 网络重试用尽
set "RC=0"
goto cleanup

:cleanup
del "%LOG_FETCH%" "%LOG_PUSH%" "%LOG_LS%" >nul 2>&1
if "%SYNC_NOPAUSE%"=="1" goto cleanup_done
if "%HADARGS%"=="1" goto cleanup_done
echo.
pause
:cleanup_done
exit /b %RC%