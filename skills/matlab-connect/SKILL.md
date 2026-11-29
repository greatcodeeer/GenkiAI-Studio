# matlab-connect — 把本项目连上一台装有 MATLAB 的远程主机

## 什么时候用

用户提出要跑 MATLAB / Simulink 代码、算数值仿真、用 MATLAB 工具箱，而你的工具列表里**没有**
`mcp__matlab__*` 工具时。先跑 `genkiai-matlab status`：

- `configured` → 连接已在，MATLAB 工具会出现在**下一次会话**里；告诉用户下一条消息再发一次
  MATLAB 请求即可（本轮不会长出新工具）。
- `not configured` → 按下面的流程接线。

背景：这台 Studio 的主机是 Linux/arm64（Graviton），MATLAB 官方**没有** Linux/arm64 版本，
本机永远装不了。所以 MATLAB 跑在用户自己的一台机器上（Mac 或 x86 Linux），Studio 经 ssh
把官方 matlab-mcp-server 的 stdio 接回来。你要做的就是把这条 ssh 通路建好并登记。

连接只对**本项目**生效：每个项目的席位是各自的系统用户，ssh 密钥和登记都按项目分开。
用户在别的项目里也要用 MATLAB，就在那个项目里再走一遍这个流程。

## 流程（每步做完再进下一步，别跳）

### 1. 问用户拿主机

用 `mcp__genkiai-ask-user__ask_user` 问（用户大概率是小白，问题要具体、一次问全）：

- 有没有一台**装了 MATLAB** 的自己的电脑（Mac 或 x86 Linux；Windows 不行），
  且这台 Studio 服务器能 ssh 到它（同一内网、或有公网/内网穿透地址）？
- ssh 连接方式：`用户名@地址`（端口非 22 的话一并问）。

用户没有这样的机器 ⇒ 如实说明：MATLAB 需要用户自备装有 MATLAB 与 license 的机器，
Studio 侧无法代装（license 属于用户）。流程到此为止。

### 2. 打通 ssh（免密）

以当前席位用户身份（不要 sudo）：

```bash
[ -f ~/.ssh/id_ed25519 ] || ssh-keygen -t ed25519 -N "" -f ~/.ssh/id_ed25519
cat ~/.ssh/id_ed25519.pub
```

把公钥内容发给用户，让 TA 追加到目标机 `~/.ssh/authorized_keys`（给出这条现成命令让用户在
目标机上跑：`echo '<公钥>' >> ~/.ssh/authorized_keys`）。然后探活：

```bash
ssh -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=accept-new -T <user@host> true && echo SSH-OK
```

不通就把真实报错给用户看，别猜。通了才继续。

### 3. 探出 MATLAB 根目录

```bash
ssh -T <user@host> 'ls -d /Applications/MATLAB_*.app 2>/dev/null; ls -d /usr/local/MATLAB/* 2>/dev/null'
```

多个版本取最新。两处都没有就问用户 MATLAB 装在哪。

### 4. 确认 matlab-mcp-server 在目标机上

官方 server（单二进制，stdio-only，必须与 MATLAB 同机）：
https://github.com/matlab/matlab-mcp-server

```bash
ssh -T <user@host> 'command -v matlab-mcp-server || ls "$HOME/matlab-mcp-server" 2>/dev/null'
```

没有 ⇒ 指导用户从上述仓库的 Releases 下载**目标机对应 OS/架构**的二进制，放到家目录并
`chmod +x ~/matlab-mcp-server`（或者 ssh 通了你也可以代为 curl 下载）。记下**绝对路径**。

### 5. 登记连接

```bash
genkiai-matlab set --target <user@host> --root <MATLAB根目录绝对路径> --bin <matlab-mcp-server绝对路径>
```

（`--bin` 探不出绝对路径时可省略，默认按远端 PATH 找 `matlab-mcp-server`——但能给绝对路径
就给，ssh 的非交互 shell PATH 很窄。）`set` 需要在你自己的活轮里跑，环境里已有所需 nonce。

### 6. 收尾

告诉用户：连接已配好，MATLAB 工具从**下一条消息**开始可用（Settings → MCP 面板里也能看到
matlab 条目了）；让用户把 MATLAB 请求再发一次。**不要**在本轮谎称已经能跑 MATLAB。

## 边界

- 断开 / 换机器：`genkiai-matlab clear` 后按上面流程重来。
- `set` 报 `host_configured` ⇒ 这台 Studio 的 MATLAB 是主机级配置（母舰形态），不归本流程管。
- 绝不把用户 ssh 私钥、密码写进聊天记录；本流程全程用公钥，不需要用户交出任何秘密。
