#!/usr/bin/env bash
# The phone page on a host name of your own, through a Cloudflare Tunnel (macOS). See docs/REMOTE.md.
#
#   bash scripts/remote-access.sh takt.example.com   set up (safe to run again) and open the pairing page
#   bash scripts/remote-access.sh status
#   bash scripts/remote-access.sh pair               open the pairing page
#   bash scripts/remote-access.sh via <server>       reach Cloudflare over one of your servers ("via off": directly)
#   bash scripts/remote-access.sh off                stop it and remove the launch agents
. "$(dirname "$0")/_common.sh"

TUNNEL_NAME="${TAKT_TUNNEL_NAME:-takt-remote}"
CONF="$TAKT_HOME/remote.json"
TUNNEL_CONF="$TAKT_HOME/remote-tunnel.yml"
AGENTS="$HOME/Library/LaunchAgents"
GATEWAY=com.takt.remote-gateway
TUNNEL=com.takt.remote-tunnel
DOMAIN="gui/$(id -u)"
NODE_BIN="$(find_node)" || { fail "Node.js >= 22.13 not found"; exit 1; }

conf() { "$NODE_BIN" -e 'let c={};try{c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))}catch{};console.log(c[process.argv[2]]||process.argv[3]||"")' "$CONF" "$1" "${2:-}"; }
loaded() { launchctl print "$DOMAIN/$1" >/dev/null 2>&1; }

status() {
  local host; host="$(conf host)"
  [ -n "$host" ] || { warn "not set up"; return 1; }
  loaded "$GATEWAY" && http_ok "http://127.0.0.1:$(conf adminPort 3082)/state" && ok "gateway is running" || fail "gateway is not running (log: $LOG_DIR/remote-gateway.log)"
  loaded "$TUNNEL" && ok "tunnel is loaded (log: $LOG_DIR/remote-tunnel.log)" || fail "tunnel is not loaded"
  [ -z "$(conf via)" ] || ok "goes to Cloudflare over $(conf via)"
  if curl -fsS -m 10 "https://$host/m/manifest.webmanifest" >/dev/null 2>&1; then ok "https://$host answers"; else warn "https://$host does not answer yet (a new DNS record can take a minute)"; fi
}

agent() { # label, log name, then the command
  local label="$1" log="$LOG_DIR/$2.log" plist="$AGENTS/$1.plist"; shift 2
  "$NODE_BIN" -e '
    const [out, label, log, home, port, ...cmd] = process.argv.slice(1);
    const x = (s) => "<string>" + s.replace(/&/g, "&amp;").replace(/</g, "&lt;") + "</string>";
    require("fs").writeFileSync(out, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key>${x(label)}
<key>ProgramArguments</key><array>${cmd.map(x).join("")}</array>
<key>EnvironmentVariables</key><dict><key>TAKT_HOME</key>${x(home)}<key>TAKT_PORT</key>${x(port)}</dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>10</integer>
<key>StandardOutPath</key>${x(log)}<key>StandardErrorPath</key>${x(log)}
</dict></plist>
`);' "$plist" "$label" "$log" "$TAKT_HOME" "$TAKT_PORT" "$@" || return 1
  if loaded "$label"; then
    launchctl bootout "$DOMAIN/$label" 2>/dev/null
    for _ in 1 2 3 4 5 6 7 8 9 10; do loaded "$label" || break; sleep 0.5; done
  fi
  launchctl bootstrap "$DOMAIN" "$plist"
}

# with "via" in remote.json, remote-line.js starts cloudflared
start_tunnel() {
  local bin; bin="$(command -v cloudflared)" || { fail "cloudflared is missing: brew install cloudflared"; return 1; }
  if [ -n "$(conf via)" ]; then agent "$TUNNEL" remote-tunnel "$NODE_BIN" "$REPO_ROOT/server/remote-line.js" "$bin" "$TUNNEL_CONF"
  else agent "$TUNNEL" remote-tunnel "$bin" tunnel --no-autoupdate --config "$TUNNEL_CONF" run; fi
}
wait_public() { for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do curl -fsS -m 5 "https://$(conf host)/m/manifest.webmanifest" >/dev/null 2>&1 && return 0; sleep 3; done; return 1; }

[ "$(uname)" = Darwin ] || { fail "this script uses launchd (macOS); on Linux see docs/REMOTE.md"; exit 1; }

case "${1:-}" in
  ''|-h|--help) sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
  status) status; exit ;;
  pair) open "http://127.0.0.1:$(conf adminPort 3082)/"; exit ;;
  via)
    [ -n "$(conf host)" ] || { fail "not set up"; exit 1; }
    [ -n "${2:-}" ] || { conf via "directly"; exit 0; }
    "$NODE_BIN" -e 'const fs=require("fs"),[f,v]=process.argv.slice(1),c=JSON.parse(fs.readFileSync(f,"utf8"));if(v==="off")delete c.via;else c.via=v;fs.writeFileSync(f,JSON.stringify(c,null,2)+"\n")' "$CONF" "$2" || exit 1
    start_tunnel || { fail "could not start the tunnel"; exit 1; }
    wait_public; status; exit ;;
  off)
    for l in "$TUNNEL" "$GATEWAY"; do launchctl bootout "$DOMAIN/$l" 2>/dev/null; rm -f "$AGENTS/$l.plist"; done
    ok "remote access is off. The tunnel and its DNS record still exist on Cloudflare; paired phones are kept in $TAKT_HOME/remote-devices.json"
    exit 0 ;;
esac

HOST="$(printf '%s' "$1" | tr 'A-Z' 'a-z')"
printf '%s' "$HOST" | grep -Eq '^([a-z0-9-]+\.)+[a-z]{2,}$' || { fail "not a host name: $1"; exit 1; }
CLOUDFLARED="$(command -v cloudflared || true)"
[ -n "$CLOUDFLARED" ] || { fail "cloudflared is missing: brew install cloudflared"; exit 1; }
[ -f "$HOME/.cloudflared/cert.pem" ] || { fail "not signed in to Cloudflare: run  cloudflared tunnel login  and pick the domain of $HOST"; exit 1; }
mkdir -p "$AGENTS"

tunnel_id() { "$CLOUDFLARED" tunnel list -o json 2>/dev/null | "$NODE_BIN" -e 'let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>{const t=(JSON.parse(s||"[]")||[]).find((x)=>x.name===process.argv[1]);console.log(t?t.id:"")})' "$TUNNEL_NAME"; }
ID="$(tunnel_id)"
if [ -z "$ID" ]; then
  "$CLOUDFLARED" tunnel create "$TUNNEL_NAME" >/dev/null || { fail "could not create the tunnel"; exit 1; }
  ID="$(tunnel_id)"
fi
CRED="$HOME/.cloudflared/$ID.json"
[ -n "$ID" ] && [ -f "$CRED" ] || { fail "tunnel $TUNNEL_NAME belongs to another computer (no $CRED): set TAKT_TUNNEL_NAME to a new name"; exit 1; }
ok "tunnel $TUNNEL_NAME"

PORT="$(conf port 3081)"; ADMIN="$(conf adminPort 3082)"
"$NODE_BIN" -e 'const [f,host,port,adminPort,via]=process.argv.slice(1);require("fs").writeFileSync(f,JSON.stringify({host,port:+port,adminPort:+adminPort,...(via?{via}:{})},null,2)+"\n")' "$CONF" "$HOST" "$PORT" "$ADMIN" "$(conf via)"
cat >"$TUNNEL_CONF" <<YML
tunnel: $ID
credentials-file: $CRED
protocol: http2
ingress:
  - hostname: $HOST
    service: http://127.0.0.1:$PORT
  - service: http_status:404
YML

agent "$GATEWAY" remote-gateway "$NODE_BIN" "$REPO_ROOT/server/remote-gateway.js" || { fail "could not start the gateway"; exit 1; }
for _ in 1 2 3 4 5 6 7 8 9 10; do http_ok "http://127.0.0.1:$ADMIN/state" && break; sleep 0.5; done
http_ok "http://127.0.0.1:$ADMIN/state" || { fail "the gateway does not answer (log: $LOG_DIR/remote-gateway.log)"; exit 1; }
ok "gateway on 127.0.0.1:$PORT"
# an existing record of that name is left alone: it may belong to something else
"$CLOUDFLARED" tunnel --config "$TUNNEL_CONF" route dns "$ID" "$HOST" || { fail "no DNS record made: is $HOST already used, or its domain not on this Cloudflare account?"; exit 1; }
start_tunnel || { fail "could not start the tunnel"; exit 1; }
wait_public
status
[ -n "${TAKT_NO_OPEN:-}" ] || open "http://127.0.0.1:$ADMIN/"
echo "  Pair a phone: http://127.0.0.1:$ADMIN/"
