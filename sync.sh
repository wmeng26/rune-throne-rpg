#!/usr/bin/env bash
# ============================================================
# sync.sh —— 本地仓库 ⇄ 云端仓库（GitHub/Gitee/GitLab）同步工具
# 单文件、零依赖（只要 git 和 Git Bash / WSL / Linux bash）。
#
# 为什么需要它：这台机器访问 github.com 是「间歇可达」的，
# 一次 git push 常常 Connection was reset / SSL timeout，
# 手工反复敲命令既慢又容易忘了确认远端到底有没有更新。
# 本脚本把「重试 + 方向判断 + 结果核验」固化成一条命令。
#
# 与 sync.cmd 的关系：两者功能等价，各管一头——
#   sync.cmd  给双击用（纯 Windows 批处理，无 bash 依赖）
#   sync.sh   给终端用（Git Bash / WSL / Linux，UTF-8 无编码顾虑）
#
# 用法（Git Bash / WSL / Linux 均可）：
#   bash sync.sh                  默认：先取后推，自动判断方向
#   bash sync.sh --pull           只从云端取
#   bash sync.sh --push           只推到云端
#   bash sync.sh --status         只看差了几笔，不联网
#   bash sync.sh -m "说明"        先提交全部改动，再同步
#   bash sync.sh --dry-run        只演练，不真正 fetch/推送
#   bash sync.sh --allow-dirty    允许带着未提交改动只拉取
#
# 可用环境变量覆盖：
#   SYNC_ATTEMPTS=20     每步网络操作的最大重试次数
#   SYNC_DELAY=4         两次重试之间的秒数
#   SYNC_BRANCH=main     目标分支（默认取当前分支）
#   SYNC_REMOTE=origin   远端名（不是 origin 时改这里）
#
# 安全约定：永不 force push；分叉（本地与云端各有新提交）时
# 只报告不自动合并；未提交改动默认拒绝同步。
#
# 退出码：0 已同步 / 1 用法或配置错误 / 2 需要人工处理（分叉等）
#         3 有未提交改动 / 4 重试用尽仍未连通
# ============================================================
set -u

# 被 sh/dash 误启动时自动切回 bash（本脚本用了数组）
[ -n "${BASH_VERSION:-}" ] || exec bash "$0" "$@"

REMOTE="${SYNC_REMOTE:-origin}"
ATTEMPTS="${SYNC_ATTEMPTS:-20}"
DELAY="${SYNC_DELAY:-4}"
MODE="auto"          # auto | pull | push | status
DRY_RUN=0
ALLOW_DIRTY=0
COMMIT_MSG=""
REMOTE_VERIFIED=0     # 本轮是否核验过远端 HEAD

# ---------- 小工具 ----------
if [ -t 1 ]; then
  C_RED=$'\033[31m'; C_GRN=$'\033[32m'; C_YEL=$'\033[33m'
  C_CYA=$'\033[36m'; C_DIM=$'\033[2m'; C_OFF=$'\033[0m'
else
  C_RED=""; C_GRN=""; C_YEL=""; C_CYA=""; C_DIM=""; C_OFF=""
fi
ts() { date '+%H:%M:%S'; }
log()  { printf '%s %s\n' "${C_DIM}[$(ts)]${C_OFF}" "$*"; }
ok()   { printf '%s %s\n' "${C_DIM}[$(ts)]${C_OFF}" "${C_GRN}✔${C_OFF} $*"; }
warn() { printf '%s %s\n' "${C_DIM}[$(ts)]${C_OFF}" "${C_YEL}!${C_OFF} $*"; }
err()  { printf '%s %s\n' "${C_DIM}[$(ts)]${C_OFF}" "${C_RED}✘${C_OFF} $*" >&2; }
hr()   { printf '%s\n' "${C_DIM}────────────────────────────────────────${C_OFF}"; }

usage() {
  cat <<'EOF'
sync.sh —— 本地仓库 ⇄ 云端仓库同步

  bash sync.sh                 默认：先取后推，自动判断方向
  bash sync.sh --pull          只从云端取（能快进才合并）
  bash sync.sh --push          只把本地提交推上去
  bash sync.sh --status        只看领先/落后几笔，不联网
  bash sync.sh -m "说明"       先提交全部改动，再同步
  bash sync.sh --dry-run       只演练，不真正 fetch/推送
  bash sync.sh --allow-dirty   允许带未提交改动（仅 --pull 时）
  bash sync.sh --help          显示本说明

环境变量：SYNC_ATTEMPTS(默认20) SYNC_DELAY(4) SYNC_REMOTE(origin) SYNC_BRANCH(当前分支)

退出码：0 已同步 / 1 用法错误 / 2 需人工处理(分叉) / 3 有未提交改动 / 4 网络重试用尽
EOF
}

# ---------- 参数 ----------
while [ $# -gt 0 ]; do
  case "$1" in
    --pull)        MODE="pull" ;;
    --push)        MODE="push" ;;
    --status)      MODE="status" ;;
    --dry-run)     DRY_RUN=1 ;;
    --allow-dirty) ALLOW_DIRTY=1 ;;
    -m|--message)  shift; COMMIT_MSG="${1:-}" ;;
    -h|--help)     usage; exit 0 ;;
    *)             err "未知参数：$1（用 --help 看用法）"; exit 1 ;;
  esac
  shift
done

# ---------- 定位仓库 ----------
TOP="$(git rev-parse --show-toplevel 2>/dev/null)" || { err "当前目录不在 Git 仓库里"; exit 1; }
cd "$TOP" || exit 1
REPO_NAME="$(basename "$TOP")"

if ! git remote get-url "$REMOTE" >/dev/null 2>&1; then
  err "没有名为 $REMOTE 的远端。先执行：git remote add $REMOTE <url>"
  exit 1
fi
REMOTE_URL="$(git remote get-url "$REMOTE")"

BRANCH="${SYNC_BRANCH:-$(git rev-parse --abbrev-ref HEAD)}"
if [ "$BRANCH" = "HEAD" ]; then
  err "当前处于游离 HEAD，请先 git switch 到某个分支"; exit 1
fi

# 网络操作用这套参数：HTTP/1.1 + 低速超时，避免半死不活地挂着
GIT_NET=(git -c http.version=HTTP/1.1 -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=20)

log "仓库：$REPO_NAME    分支：$BRANCH    远端：$REMOTE"

# ---------- 状态速览（不联网） ----------
show_offsets() {
  local ab
  ab="$(git rev-list --left-right --count "$BRANCH...$REMOTE/$BRANCH" 2>/dev/null)"
  if [ -z "$ab" ]; then
    warn "本地还没有 $REMOTE/$BRANCH 的跟踪记录（从未 fetch 过）"
    return
  fi
  AHEAD="$(echo "$ab" | awk '{print $1}')"
  BEHIND="$(echo "$ab" | awk '{print $2}')"
  log "本地领先 ${C_CYA}${AHEAD}${C_OFF} 笔，落后 ${C_CYA}${BEHIND}${C_OFF} 笔"
}

if [ "$MODE" = "status" ]; then
  show_offsets
  [ -n "$(git -c core.quotepath=false status --porcelain)" ] && warn "工作区有未提交改动" || ok "工作区干净"
  exit 0
fi

# ---------- 未提交改动 ----------
if [ -n "$(git -c core.quotepath=false status --porcelain)" ]; then
  if [ -n "$COMMIT_MSG" ]; then
    log "提交全部改动：$COMMIT_MSG"
    if [ "$DRY_RUN" = 1 ]; then
      warn "[dry-run] 跳过 git add / commit"
      git -c core.quotepath=false status --short | sed 's/^/    /'
    else
      git add -A || { err "git add 失败"; exit 1; }
      git commit -q -m "$COMMIT_MSG" || { err "git commit 失败"; exit 1; }
      ok "已提交 $(git rev-parse --short HEAD)"
    fi
  elif [ "$ALLOW_DIRTY" = 1 ] && [ "$MODE" != "push" ] && [ "$MODE" != "auto" ]; then
    warn "带着未提交改动继续（--allow-dirty），只做拉取"
  else
    err "工作区有未提交改动。用 -m \"说明\" 先提交，或 --allow-dirty（仅拉取时可用）"
    git -c core.quotepath=false status --short | sed 's/^/    /'
    exit 3
  fi
fi

# ---------- 带重试的网络操作 ----------
# retry_net <描述> <命令...>：成功返回 0；用尽次数返回 4
retry_net() {
  local desc="$1"; shift
  local i out
  for i in $(seq 1 "$ATTEMPTS"); do
    if out="$("$@" 2>&1)"; then
      [ -n "$out" ] && printf '%s\n' "$out" | sed 's/^/    /'
      return 0
    fi
    log "第 $i/$ATTEMPTS 次「$desc」失败：$(printf '%s' "$out" | tail -1)"
    # 凭据/权限类错误重试没用，直接退出
    if printf '%s' "$out" | grep -qiE 'Authentication failed|Permission denied|Repository not found|non-fast-forward'; then
      err "「$desc」被远端拒绝，重试无意义"; printf '%s\n' "$out" | sed 's/^/    /'
      return 1
    fi
    [ "$i" -lt "$ATTEMPTS" ] && sleep "$DELAY"
  done
  err "「$desc」重试 $ATTEMPTS 次仍未连通（网络间歇性中断，可稍后再跑一次）"
  return 4
}

# ---------- 核验远端 HEAD ----------
# 优先用 git ls-remote（git 自己的通道，返回的是 ref 真实值）；
# ls-remote 不通时退到 api.github.com——注意 API 有几十秒边读缓存，
# 所以调用方要允许「等一会儿再核」，并带上 no-cache 头 + 随机参数。
remote_sha() {
  local sha="" owner_repo="" url saved_attempts="$ATTEMPTS"
  url="${REMOTE_URL%.git}"
  ATTEMPTS="${SYNC_VERIFY_ATTEMPTS:-3}"
  sha="$(retry_net "ls-remote" "${GIT_NET[@]}" ls-remote "$REMOTE" "refs/heads/$BRANCH" 2>/dev/null \
        | tr -d '\r' | grep -E '^[0-9a-f]{40}$' | head -1)"
  ATTEMPTS="$saved_attempts"
  if [ -z "$sha" ] && command -v curl >/dev/null 2>&1; then
    case "$url" in
      https://github.com/*) owner_repo="${url#https://github.com/}" ;;
      git@github.com:*)     owner_repo="${url#git@github.com:}" ;;
    esac
    if [ -n "$owner_repo" ]; then
      sha="$(curl -s --max-time 25 -H 'Cache-Control: no-cache' -H 'Pragma: no-cache' \
             "https://api.github.com/repos/$owner_repo/commits/$BRANCH?nonce=$(date +%s)" 2>/dev/null \
             | grep -m1 '"sha"' | sed 's/.*"sha"[^"]*"\([0-9a-f]*\)".*/\1/')"
    fi
  fi
  printf '%s' "$sha"
}

# 允许多次复核：刚推完时，缓存/复制延迟可能让读取滞后几秒
verify_remote_equals_local() {
  local local_sha remote i tries="${VERIFY_TRIES:-6}"
  local_sha="$(git rev-parse "$BRANCH")"
  for i in $(seq 1 "$tries"); do
    remote="$(remote_sha)"
    if [ "$remote" = "$local_sha" ]; then
      ok "核验通过：云端 $BRANCH = ${local_sha:0:7}"
      REMOTE_VERIFIED=1
      return 0
    fi
    if [ -z "$remote" ]; then
      log "第 $i/$tries 次核验：读不到云端 HEAD（网络）"
    else
      log "第 $i/$tries 次核验：云端 ${remote:0:7} ≠ 本地 ${local_sha:0:7}，等待复制收敛…"
    fi
    [ "$i" -lt "$tries" ] && sleep "${VERIFY_DELAY:-4}"
  done
  REMOTE_VERIFIED=0
  warn "核验未通过：本地 ${local_sha:0:7}，云端 ${remote:0:7}"
  return 1
}

# ---------- 1) 取 ----------
do_fetch() {
  log "从 $REMOTE 取最新提交…"
  local before after
  before="$(git rev-parse "$REMOTE/$BRANCH" 2>/dev/null || echo none)"
  if [ "$DRY_RUN" = 1 ]; then
    warn "[dry-run] 跳过 fetch"
  else
    retry_net "fetch" "${GIT_NET[@]}" fetch "$REMOTE" "$BRANCH" || return $?
    after="$(git rev-parse "$REMOTE/$BRANCH" 2>/dev/null || echo none)"
    if [ "$before" = "$after" ]; then log "云端没有新提交"; else ok "已更新 $REMOTE/$BRANCH → ${after:0:7}"; fi
  fi
  show_offsets
}

# ---------- 2) 合并（只做快进） ----------
do_merge() {
  [ "${BEHIND:-0}" = "0" ] && { log "本地已含云端全部提交，无需合并"; return 0; }
  if [ "${AHEAD:-0}" != "0" ]; then
    hr
    err "历史已分叉：本地领先 ${AHEAD} 笔、落后 ${BEHIND} 笔。"
    err "本工具不会自动合并或变基，请手工处理，例如："
    err "  git pull --rebase $REMOTE $BRANCH    # 把本地提交接到云端之后"
    err "  git log --oneline --graph --all -20  # 先看清楚两边各改了什么"
    exit 2
  fi
  if [ "$DRY_RUN" = 1 ]; then
    warn "[dry-run] 跳过 merge --ff-only（落后 $BEHIND 笔）"; return 0
  fi
  log "快进合并 $BEHIND 笔…"
  if git merge --ff-only "$REMOTE/$BRANCH" 2>&1 | sed 's/^/    /'; then
    ok "快进完成 → $(git rev-parse --short HEAD)"
  else
    err "无法快进（可能本地有改动或分支关系异常）"; exit 2
  fi
}

# ---------- 3) 推 ----------
do_push() {
  show_offsets
  if [ "${AHEAD:-0}" = "0" ]; then
    log "没有待推送的提交"
    verify_remote_equals_local && return 0
    warn "云端 HEAD 读取不到或尚未对齐，稍后可跑 --status 复查"
    return 0
  fi
  if [ "$DRY_RUN" = 1 ]; then
    warn "[dry-run] 将推送 $AHEAD 笔提交："
    git -c core.quotepath=false log --oneline "$REMOTE/$BRANCH..$BRANCH" | sed 's/^/    /'
    return 0
  fi
  log "推送 $AHEAD 笔提交到 $REMOTE/$BRANCH…"
  retry_net "push" "${GIT_NET[@]}" push "$REMOTE" "$BRANCH" || return $?
  ok "推送完成"
  verify_remote_equals_local && return 0
  warn "推送命令成功，但云端 HEAD 暂未收敛；稍后可跑 --status 复查（不算失败）"
  return 0
}

# ---------- 主流程 ----------
hr
case "$MODE" in
  pull) do_fetch || exit $?; do_merge ;;
  push) do_push || exit $? ;;
  auto)
    do_fetch || exit $?
    do_merge
    do_push || exit $?
    ;;
esac
hr
if [ "$MODE" = "pull" ] || [ "$DRY_RUN" = 1 ]; then
  ok "同步结束：$REPO_NAME @ $BRANCH 已取到云端最新"
elif [ "$REMOTE_VERIFIED" = 1 ]; then
  ok "同步结束：$REPO_NAME @ $BRANCH 与 $REMOTE 完全一致"
else
  warn "同步命令全部执行完毕；云端核验未通过（不影响提交已上传）"
fi
exit 0