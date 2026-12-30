#!/usr/bin/env bash
# TAKT on a server that is always on (Linux with systemd): its services. scripts/hub.sh runs this there; see docs/HUB.md.
#
#   bash scripts/hub-server.sh start     (re)start the workbench, and the phone page when remote.json names a host
#   bash scripts/hub-server.sh status
#   bash scripts/hub-server.sh stop      stop them and take them out of the start-up
. "$(dirname "$0")/_common.sh"

UNITS="$HOME/.config/systemd/user"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
NODE_BIN="$(find_node)" || { fail "Node.js >= 22.13 not found"; exit 1; }
conf() { "$NODE_BIN" -e 'let c={};try{c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))}catch{};console.log(c[process.argv[2]]||process.argv[3]||"")' "$TAKT_HOME/$1" "$2" "${3:-}"; }
sc() { systemctl --user "$@"; }

unit() { # name, what it is, command
  mkdir -p "$UNITS"
  cat >"$UNITS/$1.service" <<UNIT
[Unit]
Description=$2
StartLimitIntervalSec=0

[Service]
Environment=TAKT_HOME=$TAKT_HOME TAKT_PORT=$TAKT_PORT LANG=C.UTF-8 PATH=$HOME/.local/bin:$(dirname "$NODE_BIN"):/usr/local/bin:/usr/bin:/bin
ExecStart=$3
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
UNIT
}

wait_http() { local _; for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do http_ok "$1" && return 0; sleep 0.5; done; return 1; }

status() {
  local bad=0
  if sc is-active -q takt-workbench && http_ok "http://127.0.0.1:$TAKT_PORT/api/status"; then ok "workbench is running"; else fail "workbench is not running (journalctl --user -u takt-workbench)"; bad=1; fi
  [ -n "$(conf remote.json host)" ] || return $bad
  if sc is-active -q takt-phone && http_ok "http://127.0.0.1:$(conf remote.json adminPort 3082)/state"; then ok "phone page is running"; else fail "phone page is not running (journalctl --user -u takt-phone)"; bad=1; fi
  if sc is-active -q takt-tunnel; then ok "tunnel is running"; else fail "tunnel is not running (journalctl --user -u takt-tunnel)"; bad=1; fi
  return $bad
}

case "${1:-}" in
  start)
    [ "$(conf config.json role)" = hub ] || { fail "$TAKT_HOME/config.json does not say \"role\": \"hub\""; exit 1; }
    sc show-environment >/dev/null 2>&1 || { fail "no systemd user session for $(id -un)"; exit 1; }
    # keeps the services running while nobody is logged in
    [ "$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null)" = yes ] || loginctl enable-linger 2>/dev/null || sudo -n loginctl enable-linger "$(id -un)" || { fail "could not enable lingering: run  sudo loginctl enable-linger $(id -un)"; exit 1; }
    unit takt-workbench "TAKT workbench" "$NODE_BIN $REPO_ROOT/server/server.js"
    ON="takt-workbench"
    if [ -n "$(conf remote.json host)" ]; then
      CLOUDFLARED="$(command -v cloudflared)" || { fail "cloudflared is missing"; exit 1; }
      unit takt-phone "TAKT phone page" "$NODE_BIN $REPO_ROOT/server/remote-gateway.js"
      unit takt-tunnel "TAKT tunnel to Cloudflare" "$CLOUDFLARED tunnel --no-autoupdate --config $TAKT_HOME/remote-tunnel.yml run"
      ON="$ON takt-phone takt-tunnel"
    fi
    sc daemon-reload && sc enable -q $ON && sc restart $ON || exit 1
    wait_http "http://127.0.0.1:$TAKT_PORT/api/status"
    [ "$ON" = takt-workbench ] || wait_http "http://127.0.0.1:$(conf remote.json adminPort 3082)/state"
    status ;;
  status) status ;;
  stop)
    for u in takt-tunnel takt-phone takt-workbench; do sc disable -q --now "$u" 2>/dev/null; rm -f "$UNITS/$u.service"; done
    sc daemon-reload
    ok "stopped" ;;
  *) sed -n '2,6p' "$0" | sed 's/^# \{0,1\}//' ;;
esac
