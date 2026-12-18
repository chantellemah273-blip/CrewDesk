import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer, request } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createRemoteProxy } from '../scripts/remote-crewdesk-proxy.mjs'

test('Remote gateway rejects unauthenticated requests, signs secure sessions and streams SSE and large uploads', { timeout: 10_000 }, async (t) => {
  const config = { subdomain: 'bot.example.test', password: randomBytes(20).toString('hex'),
    sessionKey: randomBytes(32).toString('hex'), upstreamToken: randomBytes(32).toString('hex') }
  const origin = 'https://' + config.subdomain
  let releaseSecond
  let contacted = 0
  const upstream = createServer(async (req, res) => {
    contacted++
    assert.equal(req.headers.authorization, 'Bearer ' + config.upstreamToken)
    assert.equal(req.headers.cookie, undefined)
    assert.equal(req.headers['x-forwarded-host'], config.subdomain)
    if (req.method === 'PUT') assert.equal(req.headers.origin, 'http://' + req.headers.host)
    if (req.url === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('data: first\n\n')
      releaseSecond = () => res.end('data: second\n\n')
    } else {
      const hash = createHash('sha256')
      for await (const chunk of req) hash.update(chunk)
      res.end(hash.digest('hex'))
    }
  }).listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const proxy = createRemoteProxy(config, { upstreamPort: upstream.address().port }).listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  t.after(() => { proxy.closeAllConnections(); proxy.close(); upstream.closeAllConnections(); upstream.close() })
  const call = (path, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: proxy.address().port, path, method,
      headers: { host: config.subdomain, ...headers } }, resolve)
    req.on('error', reject)
    req.end(body)
  })
  const read = async (response) => { const parts = []; for await (const chunk of response) parts.push(chunk); return Buffer.concat(parts).toString() }
  const navigation = await call('/', { headers: { accept: 'text/html' } })
  assert.equal(navigation.statusCode, 401)
  const loginPage = await read(navigation)
  assert.match(loginPage, /CrewDesk.*访问口令/s)
  assert.match(loginPage, /rel="apple-touch-icon"[^>]*href="\/home-whale-180.png"/)
  const manifest = await call('/manifest.webmanifest')
  assert.equal(manifest.statusCode, 200)
  assert.match(manifest.headers['content-type'], /^application\/manifest\+json/)
  assert.deepEqual(JSON.parse(await read(manifest)).icons.map((icon) => icon.src), ['/home-whale-192.png', '/home-whale-512.png'])
  for (const size of [180, 192, 512]) {
    const icon = await call(`/home-whale-${size}.png`)
    assert.equal(icon.statusCode, 200)
    assert.equal(icon.headers['content-type'], 'image/png')
    const parts = []
    for await (const part of icon) parts.push(part)
    const png = Buffer.concat(parts)
    assert.equal(png.readUInt32BE(16), size)
    assert.equal(png.readUInt32BE(20), size)
  }
  const head = await call('/home-whale-180.png', { method: 'HEAD' })
  assert.equal(head.statusCode, 200)
  assert.equal(await read(head), '')
  assert.equal((await call('/api/events')).statusCode, 401)
  assert.equal((await call('/api/events', { headers: { host: 'elsewhere.test' } })).statusCode, 421)
  const form = (password, from = origin) => call('/_remote/login', { method: 'POST',
    headers: { origin: from, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ password }).toString() })
  assert.equal((await form(config.password, 'https://wrong.test')).statusCode, 403)
  assert.equal((await form('incorrect')).statusCode, 401)
  const login = await form(config.password)
  assert.equal(login.statusCode, 303)
  const header = login.headers['set-cookie'][0]
  assert.match(header, /^__Host-crewdesk=.*; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=7776000$/)
  const cookie = header.split(';')[0]
  assert.equal((await call('/api/test', { method: 'POST', headers: { cookie, origin: origin + ':8443' } })).statusCode, 403)
  assert.equal((await call('/api/test', { method: 'POST', headers: { cookie, origin: 'https://wrong.test' } })).statusCode, 403)
  const tampered = cookie.slice(0, -8) + 'XXXXXXXX'
  assert.equal((await call('/api/events', { headers: { cookie: tampered } })).statusCode, 401)
  assert.equal(contacted, 0)

  const stream = await call('/api/events', { headers: { cookie } })
  assert.equal(stream.headers['x-accel-buffering'], 'no')
  const chunks = stream[Symbol.asyncIterator]()
  assert.equal((await chunks.next()).value.toString(), 'data: first\n\n')
  releaseSecond()
  assert.equal((await chunks.next()).value.toString(), 'data: second\n\n')
  assert.equal((await chunks.next()).done, true)

  const file = Buffer.alloc(12 * 1024 * 1024, 97)
  const upload = await call('/api/uploads/test/file.bin', { method: 'PUT', headers: {
    cookie, origin, 'content-type': 'application/octet-stream', 'content-length': file.length,
  }, body: file })
  assert.equal(upload.statusCode, 200)
  assert.equal(await read(upload), createHash('sha256').update(file).digest('hex'))
})
