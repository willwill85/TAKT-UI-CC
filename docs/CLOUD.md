# TAKT in your Cloudflare account

By default TAKT runs on your computer, and everything stops when it is off. With a domain in Cloudflare you can put TAKT there instead: the pages, machine list, names, labels, settings, paired devices and notifications live in your own Cloudflare account, on no machine of yours. (To keep them on a server of yours, see [HUB.md](HUB.md).)

[中文](zh-CN/CLOUD.md)

```
phone ─────┐
           ▼
     Cloudflare: pages, names, labels, settings, phones
           ▲            ▲
computer ──┘            │ one outgoing connection each
              your machines: Claude Code in tmux, terminals, files
```

Conversations, terminals and files stay on the machines and pass through while you look at them. Cloudflare keeps the names: projects, titles, labels. A machine that is off still shows its projects.

Each machine runs a small part of TAKT (`~/.takt-cloud`, a user service, 40–110 MB of memory). It opens the connection itself, so no port has to be open, and machines need no way to each other or to your computer.

## What it needs

- A domain in your Cloudflare account. One person's use normally stays within the free plan.
- On the computer you set it up from: this folder, Node.js 22.13 or newer, and SSH to the machines. The first `deploy` asks you to sign in to Cloudflare in the browser.
- On each machine: Linux with systemd, Node.js 22.13 or newer, `tmux`, `python3`, `npm`, `curl`, and an SSH server.

## Set up

```bash
bash scripts/cloud.sh deploy takt.example.com   # the address, in a domain of your account
bash scripts/cloud.sh import                    # copies the names, labels and settings of this computer
bash scripts/cloud.sh add my-server             # a name from ~/.ssh/config; once for each machine
bash scripts/cloud.sh pair                      # a code for the phone
bash scripts/cloud.sh pair computer             # a code for a computer: the full workbench
```

`import` and `add` change nothing in the TAKT on your computer. Both can be used side by side to try it out; until this computer is switched over, the one in Cloudflare closes no idle sessions by itself.

`deploy --place apac-ne` says where it is kept; only the first time counts, and near you is best. Places: `wnam`, `enam`, `sam`, `weur`, `eeur`, `apac`, `apac-ne`, `apac-se`, `oc`, `afr`, `me`.

| | |
|---|---|
| `bash scripts/cloud.sh status` | which machines and devices are connected |
| `bash scripts/cloud.sh update` | puts the TAKT of this folder there and on the machines |
| `bash scripts/cloud.sh remove my-server` | takes TAKT off a machine; conversations and files stay |

On a machine: `systemctl --user status takt-machine`, `journalctl --user -u takt-machine`.

## Devices

There is no password: only a paired device gets in. A code works once and for 5 minutes.

- A **phone** gets the phone page: conversations, terminals, files in the work folders, usage.
- A **computer** gets the workbench and may set up machines and pair or remove devices (外观与偏好设置 → 手机).

## What is different

- Moving a project from one machine to another is not possible here yet.
- Mac tools (MCP) and Syncthing need the TAKT on the computer, as before. They work while it is on.
- "Open" downloads the file.
- Typing takes the way through Cloudflare: your distance to its nearest entry, from there to where TAKT is kept, and on to the machine.

## Security

- `~/.takt-ai/cloud.json` on the computer (readable by you only) holds the key that sets this TAKT up. Whoever has it can add devices.
- Each machine has a token of its own; Cloudflare stores only its hash. A machine answers for itself and only the requests TAKT needs.
- TAKT logs in to the machine over SSH on the machine itself, with a key made for this that only works from there (`~/.ssh/takt_self`). `remove` takes it away.
- What you see passes through Cloudflare, encrypted on both legs, as with the phone page ([REMOTE.md](REMOTE.md)).
