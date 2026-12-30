#!/usr/bin/env bash
# Lets your machines reach each other's files: each gets a key of its own and a name for every other one, and with
# --mount the others' disks as folders. Run on the computer that can log in to all of them. See docs/HUB.md.
#
#   bash scripts/link-machines.sh <machine> <machine> [...]            what would be done
#   bash scripts/link-machines.sh --yes <machine> <machine> [...]      do it
#   bash scripts/link-machines.sh --yes --mount <machine> [...]        also mount them at /mnt/takt/<machine> (sshfs, sudo)
#   bash scripts/link-machines.sh --undo <machine> [...]
#
# <machine> is a name from ~/.ssh/config. One machine sees of another what the login user there may see.
. "$(dirname "$0")/_common.sh"

YES= MOUNT= UNDO= LIST=()
for a in "$@"; do
  case "$a" in
    --yes) YES=1 ;; --mount) MOUNT=1 ;; --undo) UNDO=1 ;;
    -*) fail "unknown option $a"; exit 1 ;;
    *) printf '%s' "$a" | grep -Eq '^[A-Za-z0-9][A-Za-z0-9._-]*$' || { fail "not a name: $a"; exit 1; }; LIST+=("$a") ;;
  esac
done
[ "${#LIST[@]}" -ge 2 ] || { [ -n "$UNDO" ] && [ "${#LIST[@]}" -ge 1 ]; } || { sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'; exit 1; }
S() { local h="$1"; shift; ssh -o BatchMode=yes -o ConnectTimeout=10 -o ClearAllForwardings=yes "$h" "$@"; }
low() { printf '%s' "$1" | tr 'A-Z' 'a-z'; }
g() { ssh -G "$1" 2>/dev/null | awk -v k="$2" '$1==k{print $2;exit}'; }

if [ -n "$UNDO" ]; then
  for m in "${LIST[@]}"; do
    S "$m" 'export XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}
      for u in ~/.config/systemd/user/takt-disk-*.service; do [ -f "$u" ] || continue; systemctl --user disable -q --now "$(basename "$u")"; rm -f "$u"; done; systemctl --user daemon-reload 2>/dev/null
      for d in /mnt/takt/*/; do [ -d "$d" ] && sudo -n rmdir "$d" 2>/dev/null; done
      for f in ~/.ssh/authorized_keys ~/.ssh/config; do [ -f $f ] || continue; grep -vE " takt-peer$|^Include ~/.ssh/takt_peers$" $f >$f.takt; cat $f.takt >$f; rm -f $f.takt; done
      rm -f ~/.ssh/takt_peer ~/.ssh/takt_peer.pub ~/.ssh/takt_peers ~/.ssh/takt_peers_known' </dev/null && ok "$m: undone" || fail "$m"
  done
  exit 0
fi

for m in "${LIST[@]}"; do
  S "$m" true </dev/null || { fail "cannot log in to $m"; exit 1; }
  echo "  $m ($(g "$m" user)@$(g "$m" hostname)): $(for o in "${LIST[@]}"; do [ "$o" = "$m" ] || printf 'ssh %s%s  ' "$(low "$o")" "${MOUNT:+, /mnt/takt/$(low "$o")}"; done)"
done
[ -n "$YES" ] || { echo; echo "Nothing changed. Run again with --yes to do it."; exit 0; }

PUB=() KNOWN=()
for m in "${LIST[@]}"; do
  k="$(S "$m" 'umask 077; mkdir -p ~/.ssh; [ -f ~/.ssh/takt_peer ] || ssh-keygen -q -t ed25519 -N "" -C takt-peer -f ~/.ssh/takt_peer; cut -d" " -f1,2 ~/.ssh/takt_peer.pub' </dev/null)"
  printf '%s' "$k" | grep -Eq '^ssh-ed25519 [A-Za-z0-9+/=]+$' || { fail "no key on $m"; exit 1; }
  PUB+=("$k")
  h="$(g "$m" hostname)"; p="$(g "$m" port)"
  KNOWN+=("$(S "$m" 'cat /etc/ssh/ssh_host_*_key.pub' </dev/null | awk -v n="$h,[$h]:$p" '{print n, $1, $2}')")
done

BAD=0
for i in "${!LIST[@]}"; do
  m="${LIST[$i]}"; auth=""; hosts=""; known=""
  for j in "${!LIST[@]}"; do
    [ "$i" != "$j" ] || continue
    o="${LIST[$j]}"
    # commands and files, no forwarding of any kind
    auth="${auth}restrict,pty ${PUB[$j]} takt-peer
"
    known="$known${KNOWN[$j]}
"
    hosts="${hosts}Host $(low "$o")
  HostName $(g "$o" hostname)
  User $(g "$o" user)
  Port $(g "$o" port)
  IdentityFile ~/.ssh/takt_peer
  IdentitiesOnly yes
  UserKnownHostsFile ~/.ssh/takt_peers_known ~/.ssh/known_hosts
"
  done
  printf '%s' "$known" | S "$m" 'umask 077; cat >~/.ssh/takt_peers_known' &&
  printf '%s' "$hosts" | S "$m" 'umask 077; cat >~/.ssh/takt_peers; touch ~/.ssh/config; grep -qxF "Include ~/.ssh/takt_peers" ~/.ssh/config || { printf "Include ~/.ssh/takt_peers\n\n" | cat - ~/.ssh/config >~/.ssh/config.takt && cat ~/.ssh/config.takt >~/.ssh/config; rm -f ~/.ssh/config.takt; }' &&
  printf '%s' "$auth" | S "$m" 'umask 077; f=~/.ssh/authorized_keys; touch $f; [ -z "$(tail -c1 $f)" ] || echo >>$f; while read -r l; do k="$(echo "$l" | cut -d" " -f3)"; grep -qF "$k" $f || echo "$l" >>$f; done' ||
    { fail "$m: could not write its SSH settings"; BAD=1; }
done

for m in "${LIST[@]}"; do
  for o in "${LIST[@]}"; do
    [ "$m" != "$o" ] || continue
    n="$(low "$o")"
    S "$m" "ssh -o BatchMode=yes -o ConnectTimeout=8 $n true" </dev/null >/dev/null 2>&1 && ok "$m -> $n" || { fail "$m does not reach $n"; BAD=1; continue; }
    [ -n "$MOUNT" ] || continue
    S "$m" "N='$n' bash -s" <<'SH' && ok "$m: /mnt/takt/$n" || { fail "$m: could not mount $n"; BAD=1; }
export XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}
root() { if [ "$(id -u)" = 0 ]; then "$@"; else sudo -n "$@"; fi; }
command -v sshfs >/dev/null || root sh -c 'DEBIAN_FRONTEND=noninteractive apt-get install -y -q sshfs || { apt-get update -q && DEBIAN_FRONTEND=noninteractive apt-get install -y -q sshfs; }' >/dev/null 2>&1 || exit 1
[ -d "/mnt/takt/$N" ] || { root mkdir -p "/mnt/takt/$N" && root chown "$(id -u):$(id -g)" "/mnt/takt/$N"; } || exit 1
loginctl enable-linger 2>/dev/null || root loginctl enable-linger "$(id -un)"
mkdir -p ~/.config/systemd/user
cat >~/.config/systemd/user/takt-disk-$N.service <<UNIT
[Unit]
Description=Disk of $N
StartLimitIntervalSec=0

[Service]
ExecStartPre=-/usr/bin/fusermount3 -uz /mnt/takt/$N
ExecStart=$(command -v sshfs) -f -o reconnect,ServerAliveInterval=10,ServerAliveCountMax=3,BatchMode=yes,idmap=user,follow_symlinks,dir_cache=yes $N:/ /mnt/takt/$N
ExecStop=/usr/bin/fusermount3 -uz /mnt/takt/$N
Restart=always
RestartSec=15

[Install]
WantedBy=default.target
UNIT
systemctl --user daemon-reload && systemctl --user enable -q takt-disk-$N && systemctl --user restart takt-disk-$N || exit 1
for _ in 1 2 3 4 5 6 7 8 9 10; do mountpoint -q "/mnt/takt/$N" && exit 0; sleep 1; done
exit 1
SH
  done
done
exit $BAD
