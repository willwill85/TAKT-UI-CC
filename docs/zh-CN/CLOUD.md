# 把 TAKT 放进 Cloudflare

默认情况下，TAKT 跑在你的电脑上，电脑一关就都停了。如果你有放在 Cloudflare 的域名，可以把它放到那里：网页、机器列表、项目名字、标签、设置、已配对的设备和通知，都存在你自己的 Cloudflare 账号里，不依赖你的任何一台机器。（想放在自己的服务器上，见 [HUB.md](HUB.md)。）

[English](../CLOUD.md)

对话、终端和文件一直在各自的机器上，你看的时候才经过 Cloudflare。Cloudflare 里只存名字：项目、对话标题、标签。机器关了，它的项目仍然看得到。

每台机器上跑一个小程序（在 `~/.takt-cloud`，用户服务，占 40–110 MB 内存），由它主动连出去，所以不用开放端口，机器之间、机器和电脑之间也不用互通。

## 需要什么

- 一个在你 Cloudflare 账号里的域名。一个人用，通常不超过免费额度。
- 用来设置的电脑：这个目录、Node.js 22.13 以上、能用 SSH 登录各台机器。第一次 `deploy` 会让你在浏览器里登录 Cloudflare。
- 每台机器：带 systemd 的 Linux、Node.js 22.13 以上、`tmux`、`python3`、`npm`、`curl` 和 SSH 服务。

## 设置

```bash
bash scripts/cloud.sh deploy takt.example.com   # 网址，用你账号里的域名
bash scripts/cloud.sh import                    # 复制这台电脑上的名字、标签和设置
bash scripts/cloud.sh add my-server             # ~/.ssh/config 里的名字，每台机器一次
bash scripts/cloud.sh pair                      # 给手机的配对码
bash scripts/cloud.sh pair computer             # 给电脑的配对码，打开的是完整工作台
```

`import` 和 `add` 不会改动电脑上的 TAKT，两边可以同时用，先试试看。这台电脑还没有切换过去时，Cloudflare 里的 TAKT 不会自动关闭空闲会话。

`deploy --place apac-ne` 指定存放地点，只有第一次有效，离你越近越好。可选：`wnam`、`enam`、`sam`、`weur`、`eeur`、`apac`、`apac-ne`、`apac-se`、`oc`、`afr`、`me`。

| | |
|---|---|
| `bash scripts/cloud.sh status` | 看哪些机器和设备连着 |
| `bash scripts/cloud.sh update` | 把这个目录里的 TAKT 更新到 Cloudflare 和各台机器 |
| `bash scripts/cloud.sh remove my-server` | 从一台机器上移除 TAKT，对话和文件保留 |

在机器上查看：`systemctl --user status takt-machine`、`journalctl --user -u takt-machine`。

## 设备

没有密码，只有配对过的设备能进。配对码 5 分钟内有效，只能用一次。

- **手机**：打开手机页面，能用对话、终端、工作目录里的文件和用量。
- **电脑**：打开完整工作台，还能设置机器、配对或移除设备（外观与偏好设置 → 手机）。

## 有什么不同

- 暂时不能在机器之间搬项目。
- Mac 工具（MCP）和 Syncthing 仍然靠电脑上的 TAKT，电脑开着时可用。
- 「打开」文件是下载下来。
- 打字要经过 Cloudflare：先到离你最近的入口，再到 TAKT 存放的地方，最后到机器。

## 安全

- 电脑上的 `~/.takt-ai/cloud.json`（只有你能读）是设置用的钥匙，拿到它的人可以添加设备。
- 每台机器有自己的令牌，Cloudflare 里只存它的哈希。机器只回答和自己有关、TAKT 用得到的请求。
- TAKT 在机器上通过 SSH 登录本机，用一把专门的、只能从本机使用的钥匙（`~/.ssh/takt_self`），`remove` 时会一起删掉。
- 你看到的内容会经过 Cloudflare，两段都加密，和手机网页一样。
