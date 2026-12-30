#!/usr/bin/env bash
# Moves TAKT from this computer to a server that is always on. This computer then only opens it. See docs/HUB.md.
#
#   bash scripts/hub.sh check <server>    what is there and what is missing; changes nothing
#   bash scripts/hub.sh keys <server>     let the server log in to your machines (a key of its own, no forwarding)
#   bash scripts/hub.sh move <server>     install TAKT there, copy projects, names and settings, move the phone page, switch over
#   bash scripts/hub.sh update            put the TAKT of this folder on the server
#   bash scripts/hub.sh status
#   bash scripts/hub.sh back              bring everything back to this computer
#
# <server> is a name from ~/.ssh/config. The server uses the same names for your machines as this computer.
. "$(dirname "$0")/_common.sh"

CONF="$TAKT_HOME/config.json"
OFF="$TAKT_HOME/launch-agents-off"
AGENTS="$HOME/Library/LaunchAgents"
WORKBENCH=com.takt.terminal-workbench
PHONE_AGENTS="com.takt.remote-tunnel com.takt.remote-gateway"
DIR='takt'                       # the program, in the home folder of the server
NODE_BIN="$(find_node)" || { fail "Node.js >= 22.13 not found"; exit 1; }
SSH="ssh -o BatchMode=yes -o ConnectTimeout=10 -o ClearAllForwardings=yes"

get() { "$NODE_BIN" -e 'let c={};try{c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))}catch{};console.log(c[process.argv[2]]||"")' "$1" "$2"; }
put() { "$NODE_BIN" -e 'const fs=require("fs"),[f,k,v]=process.argv.slice(1);let c={};try{c=JSON.parse(fs.readFileSync(f,"utf8"))}catch{};if(v)c[k]=v;else delete c[k];fs.writeFileSync(f,JSON.stringify(c,null,2)+"\n")' "$CONF" "$1" "${2:-}"; }
R() { $SSH "$HUB" "$@"; }
loaded() { [ "$(uname)" = Darwin ] && launchctl print "gui/$(id -u)/$1" >/dev/null 2>&1; }
# "<ssh name>" of every machine in use
machines() { "$NODE_BIN" -e 'for(const n of JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).nodes)if(n.enabled!==false&&/^[A-Za-z0-9][\w.@-]*$/.test(n.sshHost||""))console.log(n.sshHost)' "$TAKT_HOME/nodes.json" 2>/dev/null; }

HUB="${2:-$(get "$CONF" hub)}"
case "${1:-}" in check|keys|move|update|status|back) ;; *) sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;; esac
printf '%s' "$HUB" | grep -Eq '^[A-Za-z0-9][A-Za-z0-9._@-]*$' || { fail "which server? (a name from ~/.ssh/config)"; exit 1; }

check() {
  local bad=0 m
  icloud_check || bad=1
  R true || { fail "cannot log in to $HUB with a key"; return 1; }
  ok "login to $HUB"
  R 'n=$(command -v node) && "$n" -e "const [a,b]=process.versions.node.split(\".\").map(Number);process.exit(a>22||(a===22&&b>=13)?0:1)"' && ok "Node.js there" || { fail "$HUB needs Node.js 22.13 or newer"; bad=1; }
  R 'export XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}; systemctl --user show-environment >/dev/null 2>&1' && ok "systemd there" || { fail "$HUB has no systemd user services"; bad=1; }
  if [ -n "$(get "$TAKT_HOME/remote.json" host)" ]; then
    R 'command -v cloudflared >/dev/null' && ok "cloudflared there, for the phone page" || { fail "$HUB needs cloudflared for the phone page"; bad=1; }
  fi
  for m in $(machines); do
    if R "ssh -o BatchMode=yes -o ConnectTimeout=8 -o ClearAllForwardings=yes $m true" >/dev/null 2>&1; then ok "$HUB reaches $m"
    else fail "$HUB cannot log in to $m (bash scripts/hub.sh keys $HUB)"; bad=1; fi
  done
  return $bad
}

keys() {
  local pub key hub_port m g name user port hosts="" known=""
  pub="$(R 'umask 077; mkdir -p ~/.ssh; [ -f ~/.ssh/takt_hub ] || ssh-keygen -q -t ed25519 -N "" -C takt-hub -f ~/.ssh/takt_hub; cat ~/.ssh/takt_hub.pub')"
  key="$(printf '%s' "$pub" | cut -d' ' -f1,2)"
  printf '%s' "$key" | grep -Eq '^ssh-ed25519 [A-Za-z0-9+/=]+$' || { fail "no key on $HUB"; return 1; }
  hub_port="$(R 'set -- $SSH_CONNECTION; echo $4')"
  for m in $(machines); do
    g="$(ssh -G "$m" 2>/dev/null)"
    name="$(printf '%s\n' "$g" | awk '$1=="hostname"{print $2;exit}')"
    user="$(printf '%s\n' "$g" | awk '$1=="user"{print $2;exit}')"
    port="$(printf '%s\n' "$g" | awk '$1=="port"{print $2;exit}')"
    # "restrict,pty": terminals and commands, no forwarding of any kind
    $SSH "$m" "umask 077; mkdir -p ~/.ssh; f=~/.ssh/authorized_keys; touch \$f; grep -qF '$key' \$f || { [ -z \"\$(tail -c1 \$f)\" ] || echo >>\$f; echo 'restrict,pty $key takt-hub' >>\$f; }" </dev/null || { fail "cannot log in to $m from here"; return 1; }
    # the server itself is one of the machines: it has the key pair just made (machine ids can be the same on cloned disks)
    if [ "$($SSH "$m" 'cat ~/.ssh/takt_hub.pub 2>/dev/null' </dev/null)" = "$pub" ]; then name=127.0.0.1; port="$hub_port"; fi
    hosts="${hosts}Host $m
  HostName $name
  User $user
  Port $port
  IdentityFile ~/.ssh/takt_hub
  IdentitiesOnly yes
  UserKnownHostsFile ~/.ssh/takt_known_hosts ~/.ssh/known_hosts
"
    # the machine's own host keys, read over the connection that is trusted already
    known="${known}$($SSH "$m" 'cat /etc/ssh/ssh_host_*_key.pub' </dev/null | awk -v n="$name,[$name]:$port" '{print n, $1, $2}')
"
    ok "$HUB may log in to $m"
  done
  printf '%s' "$known" | R 'umask 077; cat >~/.ssh/takt_known_hosts' || return 1
  printf '%s' "$hosts" | R 'umask 077; cat >~/.ssh/takt_machines; touch ~/.ssh/config; grep -qxF "Include ~/.ssh/takt_machines" ~/.ssh/config || { printf "Include ~/.ssh/takt_machines\n\n" | cat - ~/.ssh/config >~/.ssh/config.takt && cat ~/.ssh/config.takt >~/.ssh/config; rm -f ~/.ssh/config.takt; }' || return 1
  ok "names on $HUB: ~/.ssh/takt_machines"
}

install_program() {
  COPYFILE_DISABLE=1 tar -C "$REPO_ROOT" --exclude ./node_modules --exclude ./.git --exclude ./desktop --exclude ./build -cf - . \
    | R "rm -rf ~/$DIR.new && mkdir ~/$DIR.new && tar -xf - -C ~/$DIR.new" || { fail "could not copy the program"; return 1; }
  R "cd ~/$DIR.new && npm ci --omit=dev --no-audit --no-fund >/tmp/takt-npm.log 2>&1 || { tail -15 /tmp/takt-npm.log; exit 1; }
     node -e 'require(\"node-pty\")' && cd ~ && rm -rf $DIR.old && { [ ! -d $DIR ] || mv $DIR $DIR.old; } && mv $DIR.new $DIR" || { fail "could not install on $HUB"; return 1; }
  ok "program on $HUB: ~/$DIR"
}

# projects, names, labels, settings, paired phones. Conversations stay on the machines they run on.
copy_data() { # from here to the server
  local t; t="$(mktemp -d)" || return 1
  "$NODE_BIN" - "$TAKT_HOME" "$t" <<'JS' || { rm -rf "$t"; return 1; }
const fs = require('node:fs'), path = require('node:path'), { DatabaseSync } = require('node:sqlite');
const [from, to] = process.argv.slice(2);
const db = path.join(from, 'takt-workbench.sqlite');
if (fs.existsSync(db)) {
  const out = path.join(to, 'takt-workbench.sqlite');
  new DatabaseSync(db).exec(`VACUUM INTO '${out.replace(/'/g, "''")}'`);
  new DatabaseSync(out).exec("UPDATE projects SET local_path = ''"); // folders of this computer
}
for (const f of ['session-titles.json', 'prefs.json', 'notify.json', 'usage.json', 'remote-devices.json', 'remote-push.json', 'tmux-alias']) {
  if (fs.existsSync(path.join(from, f))) fs.cpSync(path.join(from, f), path.join(to, f), { recursive: true });
}
const { nodes } = JSON.parse(fs.readFileSync(path.join(from, 'nodes.json'), 'utf8'));
fs.writeFileSync(path.join(to, 'nodes.json'), JSON.stringify({ nodes: nodes.map(({ routeMode, ...n }) => ({ ...n, localWorkDir: '' })) }, null, 2));
fs.writeFileSync(path.join(to, 'config.json'), '{\n  "role": "hub"\n}\n');
JS
  # what the server had before is kept next to it
  COPYFILE_DISABLE=1 tar -C "$t" -cf - . | R 'umask 077; mkdir -p ~/.takt-ai && cd ~/.takt-ai && if [ -f takt-workbench.sqlite ]; then b=before-$(date +%Y%m%d-%H%M%S); mkdir $b && for f in takt-workbench.sqlite* *.json; do [ ! -f "$f" ] || mv "$f" $b/; done; fi; tar -xf - && chmod 700 .'
  local r=$?; rm -rf "$t"
  [ $r = 0 ] && ok "projects, names and settings copied" || fail "could not copy the data"
  return $r
}

copy_phone() {
  local host id cred
  host="$(get "$TAKT_HOME/remote.json" host)"; [ -n "$host" ] || return 0
  id="$(awk '$1=="tunnel:"{print $2;exit}' "$TAKT_HOME/remote-tunnel.yml")"
  cred="$(awk '$1=="credentials-file:"{print $2;exit}' "$TAKT_HOME/remote-tunnel.yml")"
  printf '%s' "$id" | grep -Eq '^[0-9a-f-]{36}$' && [ -f "$cred" ] || { fail "no tunnel credentials here for $host"; return 1; }
  R 'umask 077; mkdir -p ~/.takt-ai; cat >~/.takt-ai/tunnel-credentials.json' <"$cred" || return 1
  "$NODE_BIN" -e 'const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));delete c.via;console.log(JSON.stringify(c,null,2))' "$TAKT_HOME/remote.json" | R 'umask 077; cat >~/.takt-ai/remote.json' || return 1
  sed '/^credentials-file:/d' "$TAKT_HOME/remote-tunnel.yml" | R 'umask 077; { echo "credentials-file: $HOME/.takt-ai/tunnel-credentials.json"; cat; } >~/.takt-ai/remote-tunnel.yml' || return 1
  ok "phone page $host goes along"
}

phone_here() { # off | on
  local l
  [ "$(uname)" = Darwin ] || return 0
  mkdir -p "$OFF"
  for l in $PHONE_AGENTS; do
    if [ "$1" = off ]; then
      [ ! -f "$AGENTS/$l.plist" ] || { launchctl bootout "gui/$(id -u)/$l" 2>/dev/null; mv "$AGENTS/$l.plist" "$OFF/"; }
    elif [ -f "$OFF/$l.plist" ]; then
      mv "$OFF/$l.plist" "$AGENTS/" && launchctl bootstrap "gui/$(id -u)" "$AGENTS/$l.plist"
    fi
  done
}

restart_here() {
  if loaded "$WORKBENCH"; then launchctl kickstart -k "gui/$(id -u)/$WORKBENCH"; return; fi
  [ ! -f "$RUN_DIR/workbench.pid" ] || kill "$(cat "$RUN_DIR/workbench.pid")" 2>/dev/null
  sleep 1
  bash "$REPO_ROOT/scripts/start.sh" >/dev/null
}
wait_here() { # until the local address answers, from the server ("hub") or by itself ("own")
  local _ s
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
    sleep 1; s="$(curl -fsS -m 4 "http://127.0.0.1:$TAKT_PORT/api/status" 2>/dev/null)" || continue
    case "$s" in *'"computers":'*) [ "$1" = hub ] && return 0 ;; *) [ "$1" = own ] && return 0 ;; esac
  done
  return 1
}

case "$1" in
  check) check ;;
  keys) keys && check ;;
  update) install_program && R "bash ~/$DIR/scripts/hub-server.sh start" ;;
  status)
    R "bash ~/$DIR/scripts/hub-server.sh status"
    [ "$(get "$CONF" hub)" = "$HUB" ] && ok "this computer uses the TAKT on $HUB" || warn "this computer runs its own TAKT" ;;
  move)
    [ -z "$(get "$CONF" hub)" ] || { fail "this computer already uses the TAKT on $(get "$CONF" hub)"; exit 1; }
    check || exit 1
    install_program && copy_data && copy_phone || exit 1
    R "bash ~/$DIR/scripts/hub-server.sh start" || { fail "TAKT does not run on $HUB; this computer is unchanged"; exit 1; }
    phone_here off
    put hub "$HUB"
    restart_here
    if wait_here hub; then ok "this computer now opens the TAKT on $HUB: http://127.0.0.1:$TAKT_PORT"
    else
      put hub ""; phone_here on; restart_here
      R "bash ~/$DIR/scripts/hub-server.sh stop"
      fail "could not open it from here; everything is back as it was"; exit 1
    fi ;;
  back)
    t="$(mktemp -d)" || exit 1
    R "bash ~/$DIR/scripts/hub-server.sh stop" || exit 1
    R 'cd ~/.takt-ai && node -e "const {DatabaseSync}=require(\"node:sqlite\");new DatabaseSync(\"takt-workbench.sqlite\").exec(\"PRAGMA wal_checkpoint(TRUNCATE)\")" && tar -cf - takt-workbench.sqlite $(ls -d session-titles.json prefs.json notify.json usage.json remote-devices.json remote-push.json tmux-alias 2>/dev/null)' | tar -xf - -C "$t" && [ -s "$t/takt-workbench.sqlite" ] || { fail "could not fetch the data; start it again with: bash scripts/hub.sh update"; exit 1; }
    b="$TAKT_HOME/before-back-$(date +%Y%m%d-%H%M%S)"; mkdir -p "$b"
    put hub ""
    if ! loaded "$WORKBENCH" && [ -f "$RUN_DIR/workbench.pid" ]; then kill "$(cat "$RUN_DIR/workbench.pid")" 2>/dev/null; sleep 1; fi
    for f in "$TAKT_HOME"/takt-workbench.sqlite*; do [ ! -f "$f" ] || mv "$f" "$b/"; done
    cp -R "$t"/. "$TAKT_HOME/"; rm -rf "$t"
    restart_here; phone_here on
    wait_here own && ok "TAKT runs on this computer again (what was here before: $b)" || { fail "TAKT does not answer here (log: $LOG_DIR)"; exit 1; } ;;
esac
