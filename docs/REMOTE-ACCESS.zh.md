# 手机访问同一个 CrewDesk 办公室

[返回首页](../README.zh.md) · [安全边界](../SECURITY.zh.md) · [语音通话](VOICE-CALL.zh.md)

普通的 `Start-CrewDesk.cmd` 只在本机运行。日常只在电脑上使用时，可以跳过本文。

以下是一种可选部署。需要一台运行 CrewDesk 的 Windows 电脑、自己的域名、能够配置 HTTPS 的服务器，以及版本匹配的 [frpc 和 frps](https://github.com/fatedier/frp/releases)。登录后可以操作同一个高权限办公室，适合个人使用。优先限制来源地址，妥善保管手机和访问凭据。

```text
手机浏览器
  ↓ HTTPS / WSS   crewdesk.example.com:443
服务器反向代理 → 服务器回环 127.0.0.1:13321
  ↓ frps / frpc 认证与 TLS 隧道，控制端口 7444
Windows 口令网关 127.0.0.1:3321
  ↓ 本机 Bearer 认证
CrewDesk 127.0.0.1:3320
```

**只把 HTTPS 入口提供给浏览器。** 不要把 3320、3321、13321、开发服务器、媒体网关或 ComfyUI 直接暴露在公网。下面的域名、`192.0.2.1` 和证书路径都是示例。

## 1. 初始化 Windows 侧

先完成[本机安装](CONFIGURATION.zh.md)。在项目根目录运行。

```powershell
npm ci
npm run build
node scripts/remote-crewdesk-proxy.mjs --init
```

初始化会在本机生成 `state/remote-access.json`。Windows 上会限制该目录及凭据文件的访问权限。请在本机编辑它，保留随机生成的密钥。不要展示或分享这个文件。

| 字段 | 需要做的事 |
| --- | --- |
| `vpsHost` | 改成服务器的实际地址，须与 FRP 证书的 SAN 匹配。下文以 IPv4 地址为例。 |
| `subdomain` | 改成浏览器使用的域名，例如 `crewdesk.example.com`，不填协议、路径或端口。为域名配置正确的 DNS。 |
| `frpServerPort`、`remotePort`、`proxyPort` | 默认依次为 7444、13321、3321。既有安装需要核对实际数值，两端保持一致。 |
| `frpcPath` | 本机 `frpc.exe` 的路径，也可以通过 `-FrpcPath` 或 `CREWDESK_FRPC_PATH` 指定。 |
| `frpToken` | 只通过可信渠道交给自己的 frps 进程。 |
| `password` | 浏览器登录口令。不要填入 URL。 |
| `upstreamToken`、`sessionKey` | 用于本机上游认证和远程会话签名，保留在电脑上。 |

## 2. 准备服务器上的 frps

下面的示例使用独立的 FRP 服务，只允许映射一个回环端口。如果已有共享的 frps，请单独配置并检查端口，避免覆盖现有服务。使用受信任的 CA 为 frps 签发服务器证书。假设证书位于 `/etc/crewdesk-frp/server.pem`，私钥仅服务账户可读。

<details>
<summary>可选示例 · 在隔离位置用 OpenSSL 3 创建专用 CA 和服务器证书</summary>

在受信任的机器上使用一个**全新的空目录**，先替换服务器地址。不要重复使用已有的密钥文件名。

```bash
set -eu
umask 077
mkdir crewdesk-frp-cert
cd crewdesk-frp-cert
VPS_IP=192.0.2.1
openssl req -x509 -newkey rsa:3072 -nodes -sha256 -days 3650 \
  -subj '/CN=CrewDesk FRP CA' -addext 'basicConstraints=critical,CA:TRUE' \
  -keyout ca.key -out ca.pem
openssl req -new -newkey rsa:3072 -nodes -subj "/CN=$VPS_IP" \
  -addext "subjectAltName=IP:$VPS_IP" -keyout server.key -out server.csr
openssl x509 -req -sha256 -days 365 -copy_extensions copy \
  -in server.csr -CA ca.pem -CAkey ca.key -CAcreateserial -out server.pem
openssl verify -CAfile ca.pem -verify_ip "$VPS_IP" server.pem
```

将 `server.pem`、`server.key` 安全交给服务器的 frps 进程。只把公开的 `ca.pem` 复制到 Windows 的 `state/frps-ca.pem`。将 CA 私钥离线保管并记录证书到期时间。

</details>

在独立配置文件 `frps.toml` 中写入以下内容。

```toml
bindPort = 7444
proxyBindAddr = "127.0.0.1"
allowPorts = [{ single = 13321 }]
auth.method = "token"
auth.token = "{{ .Envs.CREWDESK_FRP_TOKEN }}"
auth.additionalScopes = ["HeartBeats", "NewWorkConns"]
transport.tls.force = true
transport.tls.certFile = "/etc/crewdesk-frp/server.pem"
transport.tls.keyFile = "/etc/crewdesk-frp/server.key"
```

通过服务管理器的受保护环境文件把 `CREWDESK_FRP_TOKEN` 设置为前面生成的 `frpToken`。用相同环境执行 `frps verify -c frps.toml`，通过后使用 `frps -c frps.toml` 启动。确认只有 frpc 需要访问控制端口，13321 仅在回环监听。

参阅 FRP 的[配置文件说明](https://gofrp.org/en/docs/features/common/configure/)、[服务端设置](https://gofrp.org/en/docs/reference/server-configures/)与 [TLS 配置](https://gofrp.org/en/docs/features/common/network/network-tls/)。Windows 端在启用隧道前会校验 `state/frps-ca.pem` 是否存在，并运行 `frpc verify`。

## 3. 配置 HTTPS 反向代理

选用一种方案。浏览器入口需提供有效证书，同时转发普通 HTTP、SSE 和 WebSocket。请保留真实的 Host 与 Origin。示例使用标准 443 端口。

### Caddy

把域名替换成自己的域名，合入现有 Caddyfile，校验后重载。Caddy 的 [reverse_proxy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy) 可处理 WebSocket 升级。

```caddyfile
crewdesk.example.com {
    reverse_proxy 127.0.0.1:13321 {
        flush_interval -1
    }
}
```

### Nginx

放入现有 HTTPS `server` 块内。语音需要显式转发升级头，详见 [Nginx 的 WebSocket 说明](https://nginx.org/en/docs/http/websocket.html)。上传 API 每个文件限制 60 MiB。

```nginx
client_max_body_size 65m;

location = /api/voice/socket {
    proxy_pass http://127.0.0.1:13321;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_buffering off;
    proxy_read_timeout 75s;
}

location / {
    proxy_pass http://127.0.0.1:13321;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header Connection "";
    proxy_buffering off;
    proxy_request_buffering off;
    proxy_read_timeout 3600s;
    gzip off;
}
```

## 4. 连接与验证

先关闭普通本机启动器。远程启动器会启动带令牌的本机应用和口令网关。已有带令牌的 CrewDesk 实例时，可以在启动器进程环境中设置相同的 `CREWDESK_UPSTREAM_TOKEN`。不要在命令行粘贴密钥。没有 CA 文件时，启动器会等待证书，隧道不会建立。

```powershell
.\Start-CrewDesk-Remote.cmd
.\Start-CrewDesk-Remote.cmd -Status
```

1. 从手机网络打开自己的 HTTPS 域名，未登录应看到口令页。尝试在未登录的隐私窗口访问 `/api/state`，预期返回 401。
2. 登录后发送一条普通消息，确认回复逐步出现。再试一次短通话，核对麦克风授权和 WebSocket。应用运行期间需要保持电脑在线。
3. iPhone 或 iPad 可用 Safari 的分享菜单「添加到主屏幕」。主屏幕应用可能需要重新登录。网关签发最长 90 天的签名 Cookie，只在自己的设备上使用。
4. 停止远程访问用 `.\Start-CrewDesk-Remote.cmd -Stop`。更新代码后可用 `-Rebuild` 重新构建并重启它管理的进程。轮换密码或密钥时，先停服务、更新两端配置、再启动。设备丢失时优先关闭远程入口并轮换口令及会话密钥。
