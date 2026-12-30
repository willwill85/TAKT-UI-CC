#!/usr/bin/env bash
# The part of TAKT on a machine whose pages are in Cloudflare (Linux with systemd). scripts/cloud.sh runs this there;
# see docs/CLOUD.md. Everything is in ~/.takt-cloud.
#
#   bash cloud-machine.sh install    settings on standard input
#   bash cloud-machine.sh status
#   bash cloud-machine.sh remove
export TAKT_HOME="$HOME/.takt-cloud"
export TAKT_PORT="${TAKT_PORT:-3089}"
. "$(dirname "$0")/_common.sh"

UNITS="$HOME/.config/systemd/user"
NAME=takt-machine
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
NODE_BIN="$(find_node)" || { fail "Node.js >= 22.13 not found"; exit 1; }
sc() { systemctl --user "$@"; }

# TAKT reaches its machines over SSH, this one too: terminals then belong to a login of their own and stay when TAKT
# restarts. The key works from this machine only, for terminals and commands.
login() {
  local pub key port line f="$HOME/.ssh/authorized_keys"
  umask 077; mkdir -p "$HOME/.ssh/sockets"; touch "$f" "$HOME/.ssh/config"
  [ -f "$HOME/.ssh/takt_self" ] || ssh-keygen -q -t ed25519 -N "" -C takt-self -f "$HOME/.ssh/takt_self"
  pub="$(cat "$HOME/.ssh/takt_self.pub")"; key="$(printf '%s' "$pub" | cut -d' ' -f1,2)"
  port="${SSH_CONNECTION##* }"; case "$port" in ''|*[!0-9]*) port=22 ;; esac
  line="from=\"127.0.0.1,::1\",restrict,pty $key takt-self"
  grep -qF "$key" "$f" || { [ -z "$(tail -c1 "$f")" ] || echo >>"$f"; printf '%s\n' "$line" >>"$f"; }
  cat >"$HOME/.ssh/takt_self_config" <<CONF
Host takt-self
  HostName 127.0.0.1
  Port $port
  User $(id -un)
  IdentityFile ~/.ssh/takt_self
  IdentitiesOnly yes
  UserKnownHostsFile ~/.ssh/takt_self_known
CONF
  cat /etc/ssh/ssh_host_*_key.pub 2>/dev/null | awk -v n="127.0.0.1,[127.0.0.1]:$port" '{print n, $1, $2}' >"$HOME/.ssh/takt_self_known"
  grep -qxF 'Include ~/.ssh/takt_self_config' "$HOME/.ssh/config" || { printf 'Include ~/.ssh/takt_self_config\n\n' | cat - "$HOME/.ssh/config" >"$HOME/.ssh/config.takt" && cat "$HOME/.ssh/config.takt" >"$HOME/.ssh/config"; rm -f "$HOME/.ssh/config.takt"; }
  ssh -o BatchMode=yes -o ConnectTimeout=8 takt-self true </dev/null # standard input holds the settings
}

unit() {
  mkdir -p "$UNITS"
  cat >"$UNITS/$NAME.service" <<UNIT
[Unit]
Description=TAKT on this machine
StartLimitIntervalSec=0

[Service]
Environment=TAKT_HOME=$TAKT_HOME TAKT_PORT=$TAKT_PORT LANG=C.UTF-8 PATH=$HOME/.local/bin:$(dirname "$NODE_BIN"):/usr/local/bin:/usr/bin:/bin
ExecStart=$NODE_BIN $REPO_ROOT/server/server.js
Restart=always
RestartSec=5
# a terminal is an SSH login: nothing here needs much
MemoryMax=600M

[Install]
WantedBy=default.target
UNIT
}

status() {
  if sc is-active -q "$NAME" && http_ok "http://127.0.0.1:$TAKT_PORT/api/status"; then ok "TAKT runs on $(hostname)"; else fail "TAKT does not run on $(hostname) (journalctl --user -u $NAME)"; return 1; fi
}

case "${1:-}" in
  install)
    sc show-environment >/dev/null 2>&1 || { fail "no systemd user session for $(id -un)"; exit 1; }
    login || { fail "$(id -un) cannot log in to this machine itself over SSH"; exit 1; }
    # keeps the service running while nobody is logged in
    [ "$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null)" = yes ] || loginctl enable-linger 2>/dev/null || sudo -n loginctl enable-linger "$(id -un)" || { fail "could not enable lingering: run  sudo loginctl enable-linger $(id -un)"; exit 1; }
    "$NODE_BIN" -e '
      const fs = require("fs"), path = require("path"), home = process.env.TAKT_HOME;
      const c = JSON.parse(fs.readFileSync(0, "utf8"));
      const put = (f, s) => fs.writeFileSync(path.join(home, f), s, { mode: 0o600 });
      fs.chmodSync(home, 0o700);
      put("config.json", JSON.stringify({ role: "machine", cloud: c.cloud, ...(c.trial ? { trial: true } : {}) }, null, 2) + "\n");
      if (c.token) put("cloud-token", c.token + "\n");
      if (c.node) put("nodes.json", JSON.stringify({ nodes: [{ ...c.node, sshHost: "takt-self", enabled: true, localWorkDir: "", syncthingFolderId: "", syncthingDeviceId: "" }] }, null, 2) + "\n");
    ' || { fail "could not write $TAKT_HOME"; exit 1; }
    unit
    sc daemon-reload && sc enable -q "$NAME" && sc restart "$NAME" || exit 1
    for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30; do http_ok "http://127.0.0.1:$TAKT_PORT/api/status" && break; sleep 0.5; done
    status ;;
  status) status ;;
  remove)
    sc disable -q --now "$NAME" 2>/dev/null; rm -f "$UNITS/$NAME.service"; sc daemon-reload
    if [ -f "$HOME/.ssh/takt_self.pub" ]; then
      key="$(cut -d' ' -f1,2 "$HOME/.ssh/takt_self.pub")"
      cp -p "$HOME/.ssh/authorized_keys" "$HOME/.ssh/authorized_keys.takt" && { grep -vF "$key" "$HOME/.ssh/authorized_keys.takt" >"$HOME/.ssh/authorized_keys" || true; } && rm -f "$HOME/.ssh/authorized_keys.takt"
    fi
    cp -p "$HOME/.ssh/config" "$HOME/.ssh/config.takt" && { grep -vxF 'Include ~/.ssh/takt_self_config' "$HOME/.ssh/config.takt" >"$HOME/.ssh/config" || true; } && rm -f "$HOME/.ssh/config.takt"
    rm -f "$HOME"/.ssh/takt_self "$HOME"/.ssh/takt_self.pub "$HOME"/.ssh/takt_self_config "$HOME"/.ssh/takt_self_known
    cd "$HOME" && rm -rf "$TAKT_HOME"
    ok "TAKT is off this machine; conversations and files are untouched" ;;
  *) sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//' ;;
esac
