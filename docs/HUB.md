# TAKT on a server

By default TAKT runs on your computer: the workbench, project names, labels, settings and the phone page stop when it is off. You can move all of that to a server that is always on. Your computer then only opens it, and the phone keeps working while the computer is asleep or away. (On no machine at all, in your Cloudflare account: [CLOUD.md](CLOUD.md).)

[中文](zh-CN/HUB.md)

```
phone ──── Cloudflare ────┐
                          ▼
computer ── SSH ──▶  server "hub": workbench, names, settings, phone page
   │                      │ SSH
   │ MCP tools, sync      ▼
   └─────────────▶  your machines: Claude Code in tmux, projects
```

| | computer on | computer off |
|---|---|---|
| Conversations, terminals, files, usage, search | ✔ | ✔ |
| Phone page and its notifications | ✔ | ✔ |
| Mac tools (MCP), EasyEDA bridge | ✔ | paused |
| Syncthing copies on the computer | ✔ | paused, catches up later |

Computers are optional helpers here: each one that is on brings its tools along. The status bar and the phone's 机器 page show which are on.

## What the server needs

Linux with systemd, Node.js 22.13 or newer, about 300 MB of memory, and `cloudflared` if you use the phone page. It can be one of your machines. It must be able to log in to all of them over SSH.

On a Mac, keep TAKT out of `Documents` and `Desktop` when iCloud Drive syncs them: iCloud can take the files away to save space, and the services then do not start.

The server holds keys to your machines. Use one that only you can log in to.

## Move

On the computer, with the server's name from `~/.ssh/config`:

```bash
bash scripts/hub.sh check my-server    # changes nothing, says what is missing
bash scripts/hub.sh keys my-server     # only if it cannot log in to your machines yet
bash scripts/hub.sh move my-server
```

`keys` makes a key pair on the server and adds it to your machines with `restrict,pty` (commands and terminals, no forwarding). The names it uses go to `~/.ssh/takt_machines` on the server.

`move` installs TAKT in `~/takt` there, copies projects, names, labels, settings and paired phones, starts the services, moves the phone page with its address, and switches this computer over. Paired phones stay paired. If the last step fails, everything is put back.

Conversations are not copied: they stay on the machines they run on, and running ones go on during the move.

| | |
|---|---|
| `bash scripts/hub.sh status` | is everything running? |
| `bash scripts/hub.sh update` | puts the TAKT of this folder on the server; do it after updating the computer |
| `bash scripts/hub.sh back` | brings everything back to this computer |

On the server: `systemctl --user status takt-workbench`, `journalctl --user -u takt-workbench` (also `takt-phone`, `takt-tunnel`).

## More computers

Install TAKT on the other computer, give it the same SSH names, and put `{"hub": "my-server"}` in `~/.takt-ai/config.json` there before starting it.

## What is different

- The file panel shows the files on the machine itself, not the synced copy. Changing, moving and uploading works inside the work folder only.
- "Open" on the computer uses the synced copy when there is one, otherwise it fetches the file first.
- The workbench on the server listens on its loopback only, like on a computer. Your computer reaches it through SSH. Never put port 3080 on the network.

## Machines that reach each other's files

```bash
bash scripts/link-machines.sh server-a server-b server-c                  # shows what would be done
bash scripts/link-machines.sh --yes server-a server-b server-c            # ssh, scp and rsync between them
bash scripts/link-machines.sh --yes --mount server-a server-b server-c    # and the disks as folders
bash scripts/link-machines.sh --undo server-a server-b server-c
```

Each machine gets a key of its own (`~/.ssh/takt_peer`) and lower-case names for the others, so Claude on `server-a` can say `ssh server-b` or `rsync server-b:work/x .`. With `--mount` the disk of `server-b` is at `/mnt/takt/server-b` (sshfs, needs sudo once); it comes back by itself after an outage. One machine sees of another what the login user there may see. Whoever gets into one of them gets to the others too, so link only machines you trust alike.

Keep these folders out of anything that walks the whole disk (`find / -xdev`).
