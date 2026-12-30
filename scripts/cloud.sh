#!/usr/bin/env bash
# TAKT in your own Cloudflare account: the pages, names, labels, settings and phones live there, conversations, terminals
# and files stay on your machines. This computer is then one of the places you open TAKT from. See docs/CLOUD.md.
#
#   bash scripts/cloud.sh deploy <address>    put TAKT at this address (its domain is in your Cloudflare account)
#   bash scripts/cloud.sh import              copy projects, names, labels and settings of this computer
#   bash scripts/cloud.sh add <server>        connect a machine; --id <id>, --name <name>, --dir <work folder>
#   bash scripts/cloud.sh pair [computer]     a code for a phone, or for a computer
#   bash scripts/cloud.sh status
#   bash scripts/cloud.sh update              put the TAKT of this folder there and on the machines
#   bash scripts/cloud.sh remove <server>     take TAKT off a machine; its conversations and files stay
#
# <server> is a name from ~/.ssh/config.
. "$(dirname "$0")/_common.sh"

case "${1:-}" in deploy|import|add|pair|status|update|remove) ;; *) sed -n '2,14p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;; esac
NODE_BIN="$(find_node)" || { fail "Node.js >= 22.13 not found"; exit 1; }
exec "$NODE_BIN" --disable-warning=ExperimentalWarning "$REPO_ROOT/cloud/cli.js" "$@"
