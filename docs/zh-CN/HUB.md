# 把 TAKT 放到云端

默认情况下，TAKT 跑在你的电脑上：工作台、项目名字、标签、设置和手机网页，电脑一关就都停了。你可以把它们整个搬到一台一直开着的服务器上。之后电脑只是打开它的一个入口，电脑关机或带走时，手机照样能用。（也可以不放在任何机器上，放进你的 Cloudflare 账号：[CLOUD.md](CLOUD.md)。）

[English](../HUB.md)

| | 电脑开着 | 电脑关了 |
|---|---|---|
| 对话、终端、文件、用量、搜索 | ✔ | ✔ |
| 手机网页和通知 | ✔ | ✔ |
| Mac 工具（MCP）、嘉立创 EDA 桥 | ✔ | 暂停 |
| 电脑上的 Syncthing 副本 | ✔ | 暂停，开机后自动补上 |

电脑在这里是可有可无的帮手：哪台开着，就带来哪台的工具。状态栏和手机的「机器」页会显示哪些电脑在线。

## 服务器要求

带 systemd 的 Linux，Node.js 22.13 以上，约 300 MB 内存；要用手机网页的话还需要 `cloudflared`。它可以就是你已有的某台机器，但必须能用 SSH 登录你所有的机器。

Mac 上如果 iCloud 同步了「文稿」和「桌面」，不要把 TAKT 放在里面：iCloud 为了省空间会把文件收走，后台服务就起不来了。

这台服务器会持有登录你其他机器的钥匙，请选一台只有你自己能登录的。

## 搬过去

在电脑上运行，`my-server` 换成 `~/.ssh/config` 里的名字：

```bash
bash scripts/hub.sh check my-server    # 只检查，不改任何东西
bash scripts/hub.sh keys my-server     # 它还登录不了你的机器时才需要
bash scripts/hub.sh move my-server
```

`keys` 在服务器上生成一把专用钥匙，加到你的各台机器上，只允许执行命令和开终端，不允许端口转发。

`move` 会在服务器的 `~/takt` 装好 TAKT，复制项目、名字、标签、设置和已配对的手机，启动服务，把手机网页连同网址一起搬过去，最后让这台电脑改用它。手机不用重新配对。最后一步如果失败，会自动恢复原样。

对话不会被复制：它们一直在各自的机器上，正在跑的对话搬家时也不会中断。

| | |
|---|---|
| `bash scripts/hub.sh status` | 看运行状态 |
| `bash scripts/hub.sh update` | 把这个目录里的 TAKT 更新到服务器；电脑更新后运行 |
| `bash scripts/hub.sh back` | 全部搬回这台电脑 |

## 再加一台电脑

在那台电脑上装好 TAKT，配好同样的 SSH 名字，启动前在 `~/.takt-ai/config.json` 里写 `{"hub": "my-server"}`。

## 有什么不同

- 文件面板直接显示服务器上的文件，不再是电脑上的同步副本。新建、移动、上传只能在工作目录里进行。
- 在电脑上「打开」文件时，有同步副本就用副本，没有就先下载。
- 服务器上的工作台只监听本机地址，电脑通过 SSH 访问它。不要把 3080 端口开放到网络上。

## 让几台机器互相访问硬盘

```bash
bash scripts/link-machines.sh server-a server-b server-c                  # 只显示会做什么
bash scripts/link-machines.sh --yes server-a server-b server-c            # 互相能用 ssh、scp、rsync
bash scripts/link-machines.sh --yes --mount server-a server-b server-c    # 另外把对方的硬盘挂成文件夹
bash scripts/link-machines.sh --undo server-a server-b server-c           # 撤销
```

每台机器有自己的一把钥匙，用小写名字互相称呼，所以 `server-a` 上的 Claude 可以直接 `ssh server-b`。加 `--mount` 后，`server-b` 的硬盘在 `/mnt/takt/server-b`，断线后会自动恢复。能看到什么，取决于登录用户在对方机器上的权限。注意：谁进了其中一台，就等于进了其他几台，所以只连你同样信任的机器。
