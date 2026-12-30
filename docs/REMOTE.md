# TAKT on your phone

Most of the workbench, from a phone browser on a host name of your own: running Claudes, all conversations, new ones, terminals, files, usage and the state of your machines. Off until you set it up.

中文说明见 [zh-CN/SETUP.md](zh-CN/SETUP.md#手机访问可选)。

## Set up (macOS)

You need a domain on Cloudflare (the free plan is enough).

```bash
brew install cloudflared
cloudflared tunnel login                              # once; pick your domain
bash scripts/remote-access.sh takt.example.com        # a name that is not in use yet
```

The script creates a Cloudflare Tunnel and its DNS record, and two launch agents: the gateway and the tunnel. No port is opened on your router. It then shows a QR code: scan it with the phone's camera. To pair another device later: 机器 → 这台手机 → 配对新设备 on a phone that is paired already, `bash scripts/remote-access.sh pair`, or 设置 → 手机 in the workbench.

For a home screen icon, use "Add to Home Screen" first, open TAKT from there and type the code: on iOS that app has its own cookies, apart from Safari's. An icon added before the end of December 2026 leaves an empty strip at the bottom of the screen on iOS 26 and later (WebKit bug 313800): get a code with 配对新设备 in it, remove it, add it again and type the code.

**Terminal.** Tap it, or ⌨, for the keyboard. What you write goes out when you send it, so Chinese input and dictation work; 逐键 sends every key at once, for programs that react to single keys.

**Notifications.** 机器 → 这台手机 → 开启通知: the phone tells you when Claude waits for an answer or is done, without the page being open; a tap opens that conversation. Each phone chooses what it wants to hear about, and 不再通知 in the menu of a conversation silences that one everywhere. On an iPhone this needs TAKT on the home screen (iOS 16.4 or later).

**Slow?** 机器 → 测线路 on the phone shows where it enters Cloudflare and how long a trip takes. When the part between Cloudflare and your computer is the slow one (a proxy, a far entry point) and a server of yours has a good line: `bash scripts/remote-access.sh via <node id or ssh host>`. The tunnel then runs over ssh through that server, which only passes on encrypted bytes; without the server it goes directly, by itself. `via off` undoes it.

`status` checks it, `off` stops it. TAKT has to run and the computer has to be awake. To use the phone while the computer is off, move TAKT to a server: [HUB.md](HUB.md).

On Linux, write `$TAKT_HOME/remote.json` (`{"host": "takt.example.com"}`), run `node server/remote-gateway.js` as a service and point a tunnel, or a reverse proxy with HTTPS, at `http://127.0.0.1:3081` with the original `Host` header.

## What is exposed

```
phone ── HTTPS ──▶ Cloudflare ── tunnel ──▶ remote-gateway.js (:3081) ── short list ──▶ workbench (:3080)
```

- The workbench keeps answering on loopback only. The gateway passes on a fixed list (`remote-gateway.js`): conversations, terminals, files in the work folders of your servers, usage, machine states, and closing sessions.
- Saved prompts are the same as on the computer; the first page also shows what each running conversation is doing.
- Not on the list: adding or changing machines, routes, settings, deleting conversations or files, remote desktop, and the MCP server. Of the files on your computer only the synced work folders can be opened, and pictures that appear in a conversation.
- HTML and SVG files are shown in a sandbox without access to the page or its cookie.
- The phone keeps the page itself and the last lists, to open faster. Signing out clears the lists.
- Without a paired device only the pairing page answers. A code has 12 characters, works once, for 5 minutes, and is dropped after 8 wrong tries. Codes are made on the pairing page, which answers on the computer itself, or by a phone that is paired already; the device list says which one let a device in. After losing a phone, remove the devices it let in too.
- A paired device holds a random secret in a `Secure`, `HttpOnly` cookie; `$TAKT_HOME/remote-devices.json` keeps only its hash. It ends after 90 days without use, or at once when you remove the device.
- Notifications go from your computer through the push service of the phone's browser (Apple, Google, Mozilla or Microsoft). They are encrypted for that one phone (RFC 8291): the service sees that something was sent, not what. `$TAKT_HOME/remote-push.json` holds the signing key and the subscriptions, readable by you only; removing a device or signing out ends its subscription. No other address is ever called.
- Requests from other sites are refused (`Origin` check on every change and on the WebSocket).

**A paired phone has a terminal on your servers, and can tell Claude what to do there.** Lock the phone, and remove it on the pairing page if you lose it. Cloudflare ends the HTTPS connection, so it can technically see the traffic. For a second login in front, add a Cloudflare Access policy for the host name.
