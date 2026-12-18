import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, request } from 'node:http'
import { randomBytes } from 'node:crypto'
import { test } from 'node:test'
import { WebSocket } from 'ws'
import { attachVoiceSocket, VOICE_PATH } from '../dist/server/voice-socket.js'
import { createRemoteProxy } from './remote-crewdesk-proxy.mjs'

test('Voice upgrades require a matching Origin and login and carry bounded binary frames', { timeout: 10000 }, async (t) => {
  const config = {
    subdomain: 'bot.example.test', password: randomBytes(16).toString('hex'),
    sessionKey: randomBytes(32).toString('hex'), upstreamToken: randomBytes(32).toString('hex'),
  }
  const upstream = createServer()
  attachVoiceSocket(upstream, (req) => req.headers.authorization === 'Bearer ' + config.upstreamToken,
    (ws) => ws.close(1000))
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  t.after(() => upstream.close())
  const port = upstream.address().port
  const proxy = createRemoteProxy(config, { upstreamPort: port }).listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  t.after(() => proxy.close())
  const base = '127.0.0.1:' + proxy.address().port
  const origin = 'https://' + config.subdomain + ':8443'
  const login = await new Promise((resolve, reject) => {
    const req = request('http://' + base + '/_remote/login', { method: 'POST',
      headers: { host: config.subdomain + ':8443', origin, 'content-type': 'application/x-www-form-urlencoded' },
    }, resolve)
    req.on('error', reject)
    req.end(new URLSearchParams({ password: config.password }).toString())
  })
  assert.equal(login.statusCode, 303)
  const cookie = login.headers['set-cookie'][0].split(';')[0]
  login.resume()
  const denied = async (hostport, headers, status, path = VOICE_PATH) => {
    const ws = new WebSocket('ws://' + hostport + path, { headers })
    const [error] = await once(ws, 'error')
    assert.match(error.message, new RegExp(`Unexpected server response: ${status}$`))
  }
  await denied(base, { host: config.subdomain + ':8443', origin }, 401)
  await denied(base, { host: config.subdomain + ':8443', origin: 'https://other.example.test', cookie }, 403)
  await denied(base, { host: config.subdomain + ':8443', origin, cookie }, 404, '/api/events')
  await denied('127.0.0.1:' + port, { origin: 'http://127.0.0.1:' + port }, 401)
  const connect = async () => {
    const ws = new WebSocket('ws://' + base + VOICE_PATH, {
      headers: { host: config.subdomain + ':8443', origin, cookie, authorization: 'Bearer client-credential' },
    })
    await once(ws, 'open')
    return ws
  }
  const ws = await connect()
  ws.send('{"type":"probe"}')
  assert.equal((await once(ws, 'message'))[0].toString(), '{"type":"probe-ready"}')
  const pcm = Buffer.from([0, 0, 127, 255, 42, 0])
  ws.send(pcm)
  const [echo, binary] = await once(ws, 'message')
  assert.equal(binary, true)
  assert.deepEqual(echo, pcm)
  const oversized = await connect()
  oversized.send(Buffer.alloc(65537))
  assert.equal((await once(oversized, 'close'))[0], 1009)
})
