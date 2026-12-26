#!/usr/bin/env bash
# TAKT-UI-CC — Immortal Native SSH Terminal Session Launcher
# Usage: native-ssh-session.sh <tab-id> <remote-cwd> <ssh-host> [route-args-file]
# Completely isolated from ControlMaster & RemoteForward ports (ClearAllForwardings=yes)
# Backed by remote transparent tmux persistence + automatic network-drop recovery (exit 255).

TAB_ID="${1:-default}"
TARGET_CWD="${2:-/root/work}"
SSH_HOST="${3:-${TAKT_SSH_HOST:-}}"
# Optional: $TAKT_HOME/run/route-<nodeId>.args, written by server/route-selector.js
ROUTE_ARGS_FILE="${4:-}"

if [ -z "$SSH_HOST" ]; then
  printf "\r\n[TAKT] 此节点还没有绑定 SSH Host。\r\n点击左上角「节点」按钮，填入 ~/.ssh/config 中的主机别名（如 my-server）后重试。\r\n"
  exec bash -l
fi

# Escape single quotes so a folder name can never break out of the remote command string
TARGET_CWD_Q="$(printf '%s' "$TARGET_CWD" | sed "s/'/'\\\\''/g")"

# Sanitize tmux session name
SAFE_ID="$(echo "$TAB_ID" | tr -cd 'a-zA-Z0-9_-' | cut -c1-28)"
[ -z "$SAFE_ID" ] && SAFE_ID="main"
TMUX_SESS="takt_${SAFE_ID}"

export LANG="en_US.UTF-8"
export LC_ALL="en_US.UTF-8"
export TERM="xterm-256color"
export COLORTERM="truecolor"

# A tab can be attached to the tmux session its conversation already runs in (server/session-life.js):
# the server leaves the session name in $TAKT_TMUX_ALIAS_DIR/<tab id>, read before every (re)connect.
ALIAS_DIR="${TAKT_TMUX_ALIAS_DIR:-${TAKT_HOME:-$HOME/.takt-ai}/tmux-alias}"
ALIAS_KEY="$(printf '%s' "$TAB_ID" | tr -cd 'a-zA-Z0-9_-')"
resolve_tmux_sess() {
  TMUX_SESS="takt_${SAFE_ID}"
  if [ -n "$ALIAS_KEY" ] && [ -f "$ALIAS_DIR/$ALIAS_KEY" ]; then
    local alias_name
    alias_name="$(head -c 80 "$ALIAS_DIR/$ALIAS_KEY" 2>/dev/null | tr -cd 'a-zA-Z0-9_-')"
    case "$alias_name" in takt_?*) TMUX_SESS="$alias_name" ;; esac
  fi
}

build_remote_script() {
  REMOTE_SCRIPT="export PATH=\"\$HOME/.local/bin:\$HOME/.npm-global/bin:/usr/local/bin:\$PATH\"; CWD='${TARGET_CWD_Q}'; if ! mkdir -p \"\$CWD\" 2>/dev/null || ! cd \"\$CWD\" 2>/dev/null; then if [ -d \"\$HOME/Documents/work\" ]; then CWD=\"\$HOME/Documents/work\"; else CWD=\"\$HOME/work\"; mkdir -p \"\$CWD\" 2>/dev/null || CWD=\"\$HOME\"; fi; cd \"\$CWD\" 2>/dev/null || cd \"\$HOME\"; fi; if command -v tmux >/dev/null 2>&1; then tmux has-session -t '${TMUX_SESS}' 2>/dev/null || tmux new-session -d -s '${TMUX_SESS}' -c \"\$CWD\" 'bash -l'; tmux set-option -t '${TMUX_SESS}' status off >/dev/null 2>&1; tmux set-option -t '${TMUX_SESS}' mouse on >/dev/null 2>&1; tmux set-option -t '${TMUX_SESS}' escape-time 10 >/dev/null 2>&1; tmux set-option -t '${TMUX_SESS}' history-limit 50000 >/dev/null 2>&1; exec tmux attach-session -t '${TMUX_SESS}'; else exec bash -l; fi"
}

# tmux runs with `mouse on`, so the local terminal has mouse reporting, focus events and
# bracketed paste switched on. When the link drops, tmux never gets to switch them off:
# every mouse move then injects sequences like ESC[<35;80;20M, which show up as garbage
# while reconnecting and get typed into the remote session once it is back. Reset those
# modes whenever ssh exits, and drop whatever input piled up during the outage.
reset_term_modes() {
  printf '\033[?1000l\033[?1001l\033[?1002l\033[?1003l\033[?1005l\033[?1006l\033[?1015l\033[?1016l'
  printf '\033[?1004l\033[?2004l\033[?1l\033>\033[<u\033[>4;0m'
  printf '\033[0m\033[r\033[?1049l\033[?25h'
}

flush_input() {
  command -v perl >/dev/null 2>&1 && perl -MPOSIX -e 'tcflush(0, TCIFLUSH)' 2>/dev/null
  return 0
}

# Don't echo keys typed while (re)connecting; ssh switches the tty to raw mode once the
# session is up and restores this setting when it exits.
stty -echo 2>/dev/null || true

# >>> reconnect
# A tab nobody watches must come back by itself after an outage: failed attempts are retried automatically
# with a growing delay (seconds, last value repeats). The countdown can be skipped with Enter; Ctrl-C closes
# the tab. bash 3.2 compatible: integer "read -t" only.
SSH_BIN="${TAKT_SSH_BIN:-/usr/bin/ssh}"
RETRY_DELAYS="${TAKT_RETRY_DELAYS:-5 10 20 30 60}"

# delay before the next attempt after $1 failed attempts in a row
retry_delay() {
  local i=0 d=5
  for d in $RETRY_DELAYS; do
    i=$((i + 1))
    [ "$i" -ge "$1" ] && break
  done
  echo "$d"
}

# Countdown of $1 seconds with message $2. Returns early when Enter is pressed.
wait_before_retry() {
  local left="$1" msg="$2" t0
  flush_input
  while [ "$left" -gt 0 ]; do
    printf '\r\033[K\033[38;5;244m[TAKT] %s %s 秒后自动重连 · 回车立即重连 · Ctrl-C 关闭\033[0m' "$msg" "$left"
    t0=$(date +%s)
    if read -r -t 1 _ 2>/dev/null; then
      break
    fi
    # read came back without waiting: stdin is closed (no terminal attached), count down with sleep instead
    if [ "$(date +%s)" -eq "$t0" ]; then sleep 1; fi
    left=$((left - 1))
  done
  printf '\r\033[K'
  return 0
}
# <<< reconnect

# >>> route-args
# Extra ssh options for the node's current route (direct / Tailscale): one argument per line, "-o" followed
# by an allowed "Key=Value". Re-read before every (re)connect, so a route switch reaches an open terminal on
# its next reconnect without interrupting it. bash 3.2 compatible.
load_route_args() {
  ROUTE_ARGS=()
  if [ -z "$ROUTE_ARGS_FILE" ] || [ ! -r "$ROUTE_ARGS_FILE" ]; then return 0; fi
  local want=0 line
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    if [ "$want" -eq 1 ]; then
      want=0
      case "$line" in
        *[[:space:]]*) ;;
        HostName=?*|HostKeyAlias=?*|Port=[0-9]*|ProxyJump=none|ProxyCommand=none) ROUTE_ARGS+=("-o" "$line") ;;
      esac
    elif [ "$line" = "-o" ]; then
      want=1
    fi
  done < "$ROUTE_ARGS_FILE"
  return 0
}
# <<< route-args

QUICK_FAILS=0
HINT_SHOWN=0
LAST_ROUTE=""
while true; do
  STARTED_AT=$(date +%s)
  load_route_args
  ROUTE_NOW="默认线路"
  for a in ${ROUTE_ARGS[@]+"${ROUTE_ARGS[@]}"}; do
    case "$a" in HostName=*) ROUTE_NOW="${a#HostName=}" ;; esac
  done
  if [ -n "$LAST_ROUTE" ] && [ "$ROUTE_NOW" != "$LAST_ROUTE" ]; then
    printf "\r\n\033[38;5;244m[TAKT] 线路已切换，本次连接经由 %s\033[0m\r\n" "$ROUTE_NOW"
  fi
  LAST_ROUTE="$ROUTE_NOW"
  resolve_tmux_sess
  build_remote_script
  "$SSH_BIN" -tt \
    -o ControlMaster=no \
    -o ControlPath=none \
    -o ClearAllForwardings=yes \
    -o ServerAliveInterval=15 \
    -o ServerAliveCountMax=4 \
    -o TCPKeepAlive=yes \
    -o IPQoS=none \
    -o ConnectTimeout=10 \
    ${ROUTE_ARGS[@]+"${ROUTE_ARGS[@]}"} \
    "$SSH_HOST" "$REMOTE_SCRIPT"
  EXIT_CODE=$?
  reset_term_modes

  # Exit code 255 means the SSH transport failed or dropped. A drop after a working session retries after 2 s;
  # attempts that fail right away (link down, host unreachable, key rejected) back off: 5, 10, 20, 30, 60 s ...
  # and keep retrying, so an unattended tab reconnects on its own once the node is back.
  if [ "$EXIT_CODE" -eq 255 ]; then
    if [ $(( $(date +%s) - STARTED_AT )) -lt 10 ]; then QUICK_FAILS=$((QUICK_FAILS + 1)); else QUICK_FAILS=0; HINT_SHOWN=0; fi
    if [ "$QUICK_FAILS" -eq 0 ]; then
      printf "\r\n\033[38;5;244m[TAKT] SSH 连接中断 (code 255)，会话 (%s) 仍在远端运行。\033[0m\r\n" "$TMUX_SESS"
      wait_before_retry 2 "正在恢复，"
    else
      if [ "$QUICK_FAILS" -ge 4 ] && [ "$HINT_SHOWN" -eq 0 ]; then
        HINT_SHOWN=1
        printf "\r\n\033[31m[TAKT] 连续 %s 次无法连接 %s。\033[0m\r\n检查：ssh %s 在普通终端能否登录？~/.ssh/config、密钥、网络/VPN。\r\n" "$QUICK_FAILS" "$SSH_HOST" "$SSH_HOST"
      else
        printf "\r\n"
      fi
      wait_before_retry "$(retry_delay "$QUICK_FAILS")" "第 $QUICK_FAILS 次无法连接 ${SSH_HOST}，"
    fi
    flush_input
    continue
  fi
  break
done
