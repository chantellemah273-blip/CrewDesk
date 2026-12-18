import { spawnSync } from 'node:child_process'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { WebSocket, WebSocketServer } from 'ws'

const root = fileURLToPath(new URL('../', import.meta.url))
const sessionName = '__Host-crewdesk'
const sessionSeconds = 90 * 24 * 60 * 60
const hopHeaders = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade']
const installFiles = new Map([
  ['/manifest.webmanifest', 'application/manifest+json; charset=utf-8'],
  ['/home-whale-180.png', 'image/png'],
  ['/home-whale-192.png', 'image/png'],
  ['/home-whale-512.png', 'image/png'],
])

export function loadRemoteAccess(directory = path.join(root, 'state')) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const file = path.join(directory, 'remote-access.json')
  if (path.resolve(directory).toLowerCase() !== path.resolve(realpathSync(directory)).toLowerCase() ||
      existsSync(file) && path.resolve(file).toLowerCase() !== path.resolve(realpathSync(file)).toLowerCase()) {
    throw new Error('Remote state must be stored in the project state directory, without links.')
  }
  if (process.platform === 'win32') {
    // Establish the directory ACL before creating secrets, and constrain existing files too.
    const identity = spawnSync('whoami.exe', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true })
    const sid = identity.stdout?.match(/S-1-\d+(?:-\d+)+/)?.[0]
    if (!sid || identity.status !== 0) throw new Error('Could not resolve the Windows user SID.')
    const command = String.raw`
      $ErrorActionPreference = 'Stop'
      $entry = Get-Item -LiteralPath $env:CREWDESK_ACL_PATH -Force
      $acl = $entry.GetAccessControl([Security.AccessControl.AccessControlSections]::Access)
      $acl.SetAccessRuleProtection($true, $false)
      foreach ($rule in $acl.GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier])) { $acl.RemoveAccessRuleSpecific($rule) }
      $inherit = if ($entry.PSIsContainer) { [Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit' } else { [Security.AccessControl.InheritanceFlags]::None }
      foreach ($id in @($env:CREWDESK_ACL_SID, 'S-1-5-18')) {
        $principal = [Security.Principal.SecurityIdentifier]::new($id)
        $rule = [Security.AccessControl.FileSystemAccessRule]::new($principal, 'FullControl', $inherit, 'None', 'Allow')
        $acl.AddAccessRule($rule)
      }
      $entry.SetAccessControl($acl)
    `
    for (const target of [directory, file].filter(existsSync)) {
      const acl = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
        env: { ...process.env, CREWDESK_ACL_PATH: target, CREWDESK_ACL_SID: sid }, encoding: 'utf8', windowsHide: true,
      })
      if (acl.status !== 0) throw new Error('Could not restrict ACL on remote state: ' + (acl.stderr?.trim() || acl.error?.message || 'access denied'))
    }
  }
  if (!existsSync(file)) {
    const config = {
      vpsHost: 'YOUR_VPS_IP', subdomain: 'crewdesk.example.com', frpServerPort: 7444, remotePort: 13321,
      proxyPort: 3321, frpcPath: '', frpToken: randomBytes(32).toString('hex'),
      password: randomBytes(20).toString('base64url'), sessionKey: randomBytes(32).toString('hex'),
      upstreamToken: randomBytes(32).toString('hex'),
    }
    try { writeFileSync(file, JSON.stringify(config, null, 2) + '\n', { flag: 'wx', mode: 0o600 }) }
    catch (error) { if (error.code !== 'EEXIST') throw error }
  }
  return JSON.parse(readFileSync(file, 'utf8'))
}

const digest = (value) => createHash('sha256').update(value).digest()
const same = (left, right) => timingSafeEqual(digest(left), digest(right))
function renderLogin(error = '') {
  const status = error ? '<p role="alert">' + error + '</p>' : ''
  return '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">' +
    '<meta name="theme-color" content="#0d0d0e"><title>CrewDesk</title>' +
    '<link rel="manifest" href="/manifest.webmanifest"><link rel="apple-touch-icon" sizes="180x180" href="/home-whale-180.png">' +
    '<style>html{color-scheme:dark}body{margin:0;min-height:100dvh;display:grid;place-items:center;background:#0d0d0e;color:#eee;font:16px system-ui,sans-serif}form{width:min(340px,calc(100vw - 48px));display:grid;gap:14px}h1{font-size:25px;font-weight:600;margin:0 0 8px}input,button{font:inherit;color:inherit;padding:12px;border:1px solid #ffffff19;border-radius:12px;background:#19191b}button{background:#14b8a6;color:#101114;cursor:pointer}p{margin:0;color:#f69696}</style>' +
    '<form method="post" action="/_remote/login"><h1>CrewDesk</h1>' + status +
    '<input type="password" name="password" placeholder="访问口令" aria-label="访问口令" autocomplete="current-password" required autofocus>' +
    '<button>进入</button></form></html>'
}

function sanitizedHeaders(input) {
  const result = { ...input }
  const extra = String(input.connection ?? '').toLowerCase().split(',').map((part) => part.trim())
  for (const key of [...hopHeaders, ...extra]) delete result[key]
  return result
}

export function createRemoteProxy(config, { upstreamPort = 3320 } = {}) {
  if (!/^[a-z0-9.-]+$/i.test(config.subdomain) || typeof config.password !== 'string' || config.password.length < 8 ||
    !/^[\da-f]{64}$/i.test(config.sessionKey) || !/^[\da-f]{64}$/i.test(config.upstreamToken)) {
    throw new Error('Invalid remote access configuration.')
  }
  const domain = config.subdomain.toLowerCase()
  const allowedHosts = new Set([domain, domain + ':443', domain + ':8443'])
  const allowedOrigins = new Set(['https://' + domain, 'https://' + domain + ':8443'])
  const sign = (expires) => createHmac('sha256', config.sessionKey).update(domain + ':' + expires + ':' + digest(config.password).toString('hex')).digest('base64url')
  let blockedUntil = 0
  let failures = 0
  const respond = (res, code, message, type = 'text/plain; charset=utf-8') => {
    res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
    res.end(message)
  }
  const login = async (req, res) => {
    if (Date.now() < blockedUntil) return respond(res, 429, renderLogin('尝试次数过多，请稍后再试。'), 'text/html; charset=utf-8')
    if (!String(req.headers['content-type'] ?? '').startsWith('application/x-www-form-urlencoded')) return respond(res, 415, 'Unsupported form')
    const chunks = []
    let length = 0
    for await (const chunk of req) {
      length += chunk.length
      if (length > 4096) {
        respond(res, 413, 'Form too large')
        return
      }
      chunks.push(chunk)
    }
    const password = new URLSearchParams(Buffer.concat(chunks).toString()).get('password') ?? ''
    if (!same(password, config.password)) {
      if (++failures >= 12) { failures = 0; blockedUntil = Date.now() + 60_000 }
      return respond(res, 401, renderLogin('访问口令不正确。'), 'text/html; charset=utf-8')
    }
    failures = 0
    const expires = Math.floor(Date.now() / 1000) + sessionSeconds
    res.writeHead(303, {
      'Location': '/', 'Cache-Control': 'no-store',
      'Set-Cookie': sessionName + '=' + expires + '.' + sign(expires) + '; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=' + sessionSeconds,
    })
    res.end()
  }
  const authorized = (req) => {
    const prefix = sessionName + '='
    const value = req.headers.cookie?.split(';').map((part) => part.trim()).find((part) => part.startsWith(prefix))?.slice(prefix.length)
    const match = /^(\d{1,12})\.([a-zA-Z0-9_-]{43})$/.exec(value ?? '')
    return !!match && Number(match[1]) > Date.now() / 1000 && same(match[2], sign(match[1]))
  }

  const server = createServer((req, res) => {
    res.setHeader('Referrer-Policy', 'same-origin')
    res.setHeader('X-Frame-Options', 'SAMEORIGIN')
    const host = req.headers.host?.toLowerCase()
    if (req.url === '/_remote/health' && /^(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(host ?? '')) {
      res.writeHead(204).end()
      return
    }
    if (!allowedHosts.has(host ?? '')) return respond(res, 421, 'Unexpected host')
    const pathname = req.url?.split('?')[0]
    if (!pathname?.startsWith('/') || pathname.startsWith('//') || pathname.includes('\\')) return respond(res, 400, 'Bad request')
    const origin = req.headers.origin
    if ((origin && (!allowedOrigins.has(origin) || (origin !== 'https://' + host && !(host === domain + ':443' && origin === 'https://' + domain)))) ||
        (!['GET', 'HEAD'].includes(req.method) && (!origin || ['cross-site', 'same-site'].includes(req.headers['sec-fetch-site'])))) {
      return respond(res, 403, 'Origin rejected')
    }
    if (pathname === '/_remote/login' && req.method === 'POST') {
      void login(req, res).catch(() => { if (!res.headersSent) respond(res, 400, 'Bad form'); else res.destroy() })
      return
    }
    const installType = installFiles.get(pathname)
    if (installType && (req.method === 'GET' || req.method === 'HEAD')) {
      try {
        const data = readFileSync(path.join(root, 'client', 'public', pathname.slice(1)))
        res.writeHead(200, { 'Content-Type': installType, 'Content-Length': data.length, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' })
        res.end(req.method === 'HEAD' ? undefined : data)
      } catch { respond(res, 404, 'Not found') }
      return
    }
    if (!authorized(req)) {
      const navigation = req.method === 'GET' && req.headers.accept?.includes('text/html') &&
        !pathname.startsWith('/api/') && !pathname.startsWith('/assets/')
      return navigation ? respond(res, 401, renderLogin(), 'text/html; charset=utf-8') :
        respond(res, 401, JSON.stringify({ error: '请重新登录 CrewDesk' }), 'application/json; charset=utf-8')
    }
    const headers = sanitizedHeaders(req.headers)
    for (const key of Object.keys(headers)) if (key.startsWith('x-forwarded-') || key === 'forwarded') delete headers[key]
    delete headers.cookie
    delete headers.authorization
    headers.host = '127.0.0.1:' + upstreamPort
    if (headers.origin) headers.origin = 'http://' + headers.host
    headers['x-forwarded-proto'] = 'https'
    headers['x-forwarded-host'] = domain
    const upstreamToken = process.env.CREWDESK_UPSTREAM_TOKEN || config.upstreamToken
    headers.authorization = 'Bearer ' + upstreamToken
    const outgoing = request({ host: '127.0.0.1', port: upstreamPort, path: req.url, method: req.method, headers }, (incoming) => {
      const outgoingHeaders = sanitizedHeaders(incoming.headers)
      delete outgoingHeaders['set-cookie']
      // The upstream's optional token login is for local access; the gateway owns the public session.
      outgoingHeaders['cache-control'] = 'no-store'
      if (String(outgoingHeaders['content-type']).includes('text/event-stream')) outgoingHeaders['x-accel-buffering'] = 'no'
      res.writeHead(incoming.statusCode ?? 502, outgoingHeaders)
      res.flushHeaders()
      incoming.on('error', () => res.destroy())
      incoming.pipe(res)
    })
    outgoing.on('error', () => { if (!res.headersSent) respond(res, 502, 'CrewDesk 暂时无法连接'); else res.destroy() })
    req.on('error', () => outgoing.destroy())
    res.on('close', () => outgoing.destroy())
    req.pipe(outgoing)
  })
  server.requestTimeout = 0
  const voicePath = '/api/voice/socket'
  const voice = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024, perMessageDeflate: false })
  server.on('upgrade', (req, socket, head) => {
    const host = req.headers.host?.toLowerCase()
    const origin = req.headers.origin
    const status = req.url !== voicePath ? '404 Not Found' : !allowedHosts.has(host ?? '') ? '421 Misdirected Request' :
      !allowedOrigins.has(origin ?? '') || (origin !== 'https://' + host && !(host === domain + ':443' && origin === 'https://' + domain)) ||
      ['cross-site', 'same-site'].includes(req.headers['sec-fetch-site']) ? '403 Forbidden' :
      !authorized(req) ? '401 Unauthorized' : voice.clients.size >= 16 ? '503 Service Unavailable' : undefined
    if (status) {
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
      return
    }
    // Authenticate the public Origin and session before creating an internal credential.
    const local = '127.0.0.1:' + upstreamPort
    const upstream = new WebSocket('ws://' + local + voicePath, {
      origin: 'http://' + local, headers: { authorization: 'Bearer ' + (process.env.CREWDESK_UPSTREAM_TOKEN || config.upstreamToken) },
      handshakeTimeout: 5000, maxPayload: 64 * 1024, perMessageDeflate: false,
    })
    let browser
    const onSocketError = () => upstream.terminate()
    socket.once('error', onSocketError)
    socket.once('close', onSocketError)
    upstream.on('error', () => {
      if (!browser && !socket.destroyed) socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
      else browser?.close(1011, 'Voice upstream unavailable')
    })
    upstream.once('open', () => {
      socket.removeListener('error', onSocketError)
      socket.removeListener('close', onSocketError)
      if (socket.destroyed) { upstream.terminate(); return }
      voice.handleUpgrade(req, socket, head, (client) => {
        browser = client
        const forward = (destination, data, binary) => {
          if (destination.readyState !== WebSocket.OPEN) return
          if (destination.bufferedAmount + data.length > 512 * 1024) {
            browser.close(1013, 'Audio buffer full')
            upstream.close(1013, 'Audio buffer full')
            return
          }
          destination.send(data, { binary }, (error) => { if (error) destination.terminate() })
        }
        let alive = true
        client.on('pong', () => { alive = true })
        const heartbeat = setInterval(() => {
          if (!authorized(req)) { client.close(1008, 'Login expired'); upstream.close(1008); return }
          if (!alive) { client.terminate(); return }
          alive = false
          client.ping()
        }, 15_000).unref()
        const closePeer = (peer, code) => peer.close(code === 1000 || (code >= 1007 && code <= 1014) ? code : 1001)
        client.on('error', () => { /* ws sends the close code for invalid frames. */ })
        client.on('message', (data, binary) => forward(upstream, data, binary))
        upstream.on('message', (data, binary) => forward(client, data, binary))
        client.once('close', (code) => { clearInterval(heartbeat); closePeer(upstream, code) })
        upstream.once('close', (code) => closePeer(client, code))
      })
      if (!browser) upstream.terminate()
    })
  })
  return server
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const config = loadRemoteAccess(process.env.CREWDESK_REMOTE_STATE || undefined)
  if (process.argv.includes('--init')) {
    console.log('CrewDesk remote settings ready.')
  } else {
    const port = Number(config.proxyPort)
    if (!Number.isInteger(port) || port < 1 || port > 65535 || port === 3320) throw new Error('Invalid proxy port.')
    createRemoteProxy(config).listen(port, '127.0.0.1', () => console.log('CrewDesk gateway listening on 127.0.0.1:' + port))
  }
}
