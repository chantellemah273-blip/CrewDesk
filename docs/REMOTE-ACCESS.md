# Accessing the Same CrewDesk Office from Your Phone

[简体中文](REMOTE-ACCESS.zh.md)

[Back to Home](../README.md) · [Security Boundaries](../SECURITY.md) · [Voice Calls](VOICE-CALL.md)

The regular `Start-CrewDesk.cmd` runs only on the local machine. If you only use CrewDesk on your computer day to day, you can skip this document.

Below is one optional deployment. It requires a Windows computer running CrewDesk, your own domain, a server where you can configure HTTPS, and matching versions of [frpc and frps](https://github.com/fatedier/frp/releases). After signing in, you can operate the same high-privilege office, so this is suited to personal use. Restrict source addresses first, and keep your phone and access credentials safe.

```text
Phone browser
  ↓ HTTPS / WSS   crewdesk.example.com:443
Server reverse proxy → server loopback 127.0.0.1:13321
  ↓ frps / frpc authentication and TLS tunnel, control port 7444
Windows password gateway 127.0.0.1:3321
  ↓ local bearer-token authentication
CrewDesk 127.0.0.1:3320
```

**Expose only the HTTPS entry point to browsers.** Do not expose 3320, 3321, 13321, dev servers, media gateways, or ComfyUI directly to the public internet. The domain, `192.0.2.1`, and certificate paths below are all examples.

## 1. Initialize the Windows Side

First complete the [local installation](CONFIGURATION.md). Run the following from the project root.

```powershell
npm ci
npm run build
node scripts/remote-crewdesk-proxy.mjs --init
```

Initialization creates `state/remote-access.json` locally. On Windows, access permissions for that directory and the credential files are restricted. Edit it on the local machine, and keep the randomly generated keys. Do not display or share this file.

| Field | What to do |
| --- | --- |
| `vpsHost` | Change to the server's actual address; it must match the FRP certificate's SAN. The examples below use an IPv4 address. |
| `subdomain` | Change to the domain the browser will use, such as `crewdesk.example.com`, without a scheme, path, or port. Configure the correct DNS for the domain. |
| `frpServerPort`, `remotePort`, `proxyPort` | Defaults are 7444, 13321, and 3321, respectively. For existing installations, verify the actual values and keep both ends consistent. |
| `frpcPath` | Path to the local `frpc.exe`; you can also specify it with `-FrpcPath` or `CREWDESK_FRPC_PATH`. |
| `frpToken` | Give this only to your own frps process through a trusted channel. |
| `password` | Browser sign-in password. Do not put it in a URL. |
| `upstreamToken`, `sessionKey` | Used for local upstream authentication and remote session signing; keep them on the computer. |

## 2. Prepare frps on the Server

The example below uses a dedicated FRP service that allows mapping only one loopback port. If you already have a shared frps, configure this separately and check the ports to avoid overwriting existing services. Use a trusted CA to issue the server certificate for frps. Assume the certificate is at `/etc/crewdesk-frp/server.pem` and the private key is readable only by the service account.

<details>
<summary>Optional example · Create a dedicated CA and server certificate with OpenSSL 3 in an isolated location</summary>

On a trusted machine, use a **brand-new empty directory**, and replace the server address first. Do not reuse existing key file names.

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

Give `server.pem` and `server.key` securely to the server's frps process. Copy only the public `ca.pem` to `state/frps-ca.pem` on Windows. Keep the CA private key offline and record the certificate expiration date.

</details>

Put the following in a dedicated configuration file, `frps.toml`.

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

Set `CREWDESK_FRP_TOKEN` to the `frpToken` generated earlier through the service manager's protected environment file. Run `frps verify -c frps.toml` with the same environment, and once it passes, start with `frps -c frps.toml`. Ensure only frpc needs to reach the control port and that 13321 listens only on loopback.

See FRP's [configuration file documentation](https://gofrp.org/en/docs/features/common/configure/), [server settings](https://gofrp.org/en/docs/reference/server-configures/), and [TLS configuration](https://gofrp.org/en/docs/features/common/network/network-tls/). Before enabling the tunnel, the Windows side checks whether `state/frps-ca.pem` exists and runs `frpc verify`.

## 3. Configure the HTTPS Reverse Proxy

Choose one option. The browser entry point must present a valid certificate and forward plain HTTP, SSE, and WebSocket. Preserve the real Host and Origin. The examples use the standard port 443.

### Caddy

Replace the domain with your own, merge into the existing Caddyfile, validate, and reload. Caddy's [reverse_proxy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy) handles WebSocket upgrades.

```caddyfile
crewdesk.example.com {
    reverse_proxy 127.0.0.1:13321 {
        flush_interval -1
    }
}
```

### Nginx

Place inside an existing HTTPS `server` block. Voice requires explicit forwarding of the upgrade headers; see [Nginx's WebSocket documentation](https://nginx.org/en/docs/http/websocket.html) for details. The upload API limits each file to 60 MiB.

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

## 4. Connect and Verify

First close the regular local launcher. The remote launcher starts the local app with a token and the password gateway. If you already have a token-enabled CrewDesk instance, you can set the same `CREWDESK_UPSTREAM_TOKEN` in the launcher process environment. Do not paste secrets on the command line. Without the CA file, the launcher waits for the certificate and does not establish the tunnel.

```powershell
.\Start-CrewDesk-Remote.cmd
.\Start-CrewDesk-Remote.cmd -Status
```

1. Open your HTTPS domain from a mobile network; when not signed in, you should see the password page. Try visiting `/api/state` in a private window while not signed in; expect a 401.
2. After signing in, send a regular message and confirm the reply appears progressively. Then try a short call to check microphone permission and WebSocket. The computer must stay online while the app is running.
3. On iPhone or iPad, you can use Safari's Share menu, "Add to Home Screen." The Home Screen app may require you to sign in again. The gateway issues a signed cookie valid for up to 90 days; use it only on your own devices.
4. To stop remote access, use `.\Start-CrewDesk-Remote.cmd -Stop`. After updating the code, use `-Rebuild` to rebuild and restart the processes it manages. When rotating the password or keys, stop the service first, update the configuration on both ends, then start it again. If a device is lost, first close the remote entry point and rotate the password and session key.
