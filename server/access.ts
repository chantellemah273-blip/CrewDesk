import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import express from 'express'

const COOKIE = 'crewdesk_session'
const apiPath = /^\/api(?:\/|$)/i
const LOOPBACK = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i
const digest = (text: string) => createHash('sha256').update(text).digest()

/** The app runs with the user's desktop privileges. Protect even a tokenless loopback instance. */
export function installAccess(app: express.Express, token: string | null, localOnly: boolean) {
  const session = randomBytes(32).toString('base64url')
  const matches = (candidate?: unknown) => typeof candidate === 'string' && !!token &&
    timingSafeEqual(digest(token), digest(candidate))

  function authorized(req: IncomingMessage): boolean {
    if (!token || matches(req.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1])) return true
    return req.headers.cookie?.split(';').some((part) => part.trim() === COOKIE + '=' + session) ?? false
  }

  app.use((req, res, next) => {
    // A no-referrer document can submit a form with Origin: null. Keep same-origin logins verifiable.
    res.setHeader('Referrer-Policy', 'same-origin')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('X-Frame-Options', 'SAMEORIGIN')
    const host = req.headers.host?.toLowerCase()
    const origin = req.headers.origin
    if (!host || (localOnly && !LOOPBACK.test(host))) return res.status(421).end()
    if (apiPath.test(req.path)) {
      res.setHeader('Cache-Control', 'no-store')
      if ((origin && origin !== 'http://' + host && origin !== 'https://' + host) ||
          req.headers['sec-fetch-site'] === 'cross-site') {
        return res.status(403).json({ error: 'Origin rejected' })
      }
    }
    next()
  })

  // The gateway authenticates separately. Never put the upstream token in URLs, logs or browser cookies.
  if (token) {
    app.get('/api/login', (_req, res) => res.type('html').send(loginPage()))
    app.post('/api/login', express.urlencoded({ extended: false, limit: '4kb' }), (req, res) => {
      if (!matches(req.body?.token)) return res.status(401).type('html').send(loginPage('Invalid access token'))
      res.cookie(COOKIE, session, { httpOnly: true, sameSite: 'strict', path: '/' })
      res.redirect(303, '/')
    })
    app.use((req, res, next) => {
      if (authorized(req)) return next()
      res.setHeader('Cache-Control', 'no-store')
      if (apiPath.test(req.path)) return res.status(401).json({ error: 'unauthorized' })
      res.status(401).type('html').send(loginPage())
    })
  }

  app.get('/api/health', (_req, res) => res.json({ app: 'CrewDesk', tokenRequired: !!token, skillInstall: 'create-only-v1' }))
  return authorized
}

function loginPage(error = ''): string {
  return `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>CrewDesk</title>
<style>html{color-scheme:dark}body{display:grid;place-items:center;background:#141414;min-height:100dvh;margin:0;font:16px system-ui}
form{display:grid;gap:14px;width:min(340px,85vw)}h1{font-size:26px}input,button{font:inherit;padding:12px;border-radius:12px;border:1px solid #ffffff19}
button{background:#e6f1ff;color:#14233a;cursor:pointer}p{color:#ffb4b4;margin:0}</style>
<form method="post" action="/api/login"><h1>CrewDesk</h1>
<input type="password" autocomplete="current-password" aria-label="Access token" placeholder="Access token" name="token" required autofocus>
${error ? '<p role="alert">' + error + '</p>' : ''}<button>Sign in</button></form></html>`
}
