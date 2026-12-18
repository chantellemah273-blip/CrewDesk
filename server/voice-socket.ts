import type { IncomingMessage, Server } from 'node:http'
import { WebSocket, WebSocketServer } from 'ws'

export const VOICE_PATH = '/api/voice/socket'
export const VOICE_FRAME_LIMIT = 64 * 1024
export const VOICE_BUFFER_LIMIT = 512 * 1024

export function voiceSend(socket: WebSocket | undefined, data: string | Buffer): boolean {
  if (!socket || socket.readyState !== WebSocket.OPEN) return false
  if (socket.bufferedAmount + Buffer.byteLength(data) > VOICE_BUFFER_LIMIT) {
    socket.close(1013, 'Audio buffer full')
    return false
  }
  socket.send(data, (err) => { if (err) socket.terminate() })
  return true
}

export function localVoiceOrigin(req: IncomingMessage): boolean {
  const host = req.headers.host ?? ''
  return /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/.test(host) &&
    (req.headers.origin === `http://${host}` || req.headers.origin === `https://${host}`)
}

export function attachVoiceSocket(server: Server, authorized: (req: IncomingMessage) => boolean, connect: (ws: WebSocket) => void): void {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: VOICE_FRAME_LIMIT, perMessageDeflate: false })
  server.on('upgrade', (req, socket, head) => {
    const status = req.url !== VOICE_PATH ? '404 Not Found' : !localVoiceOrigin(req) ? '403 Forbidden' :
      !authorized(req) ? '401 Unauthorized' : sockets.clients.size >= 16 ? '503 Service Unavailable' : undefined
    if (status) {
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
      return
    }
    sockets.handleUpgrade(req, socket, head, (ws) => {
      ws.on('error', () => { /* ws sends the close code for invalid frames. */ })
      let alive = true
      ws.on('pong', () => { alive = true })
      const heartbeat = setInterval(() => {
        if (!alive) return ws.terminate()
        alive = false
        ws.ping()
      }, 15_000).unref()
      ws.once('close', () => clearInterval(heartbeat))
      const first = setTimeout(() => ws.close(1008, 'Voice start required'), 8000).unref()
      ws.once('close', () => clearTimeout(first))
      ws.once('message', (data, binary) => {
        clearTimeout(first)
        if (!binary && data.toString() === '{"type":"probe"}') {
          ws.once('message', (frame, isBinary) => {
            if (!isBinary || !Buffer.isBuffer(frame) || frame.length > 1024) ws.close(1008, 'Invalid probe')
            else { voiceSend(ws, frame); ws.close(1000) }
          })
          setTimeout(() => ws.close(1000), 3000).unref()
          voiceSend(ws, '{"type":"probe-ready"}')
          return
        }
        if (binary) { ws.close(1008, 'Voice start required'); return }
        connect(ws)
        ws.emit('message', data, false)
      })
    })
  })
}
