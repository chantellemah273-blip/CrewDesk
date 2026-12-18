import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

async function install() {
  const env = fileURLToPath(new URL('../.env', import.meta.url))
  if (existsSync(env)) process.loadEnvFile(env)
  const port = process.env.PORT ?? '3320'
  if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) throw Error()
  const file = process.argv.includes('--zh') ? 'skills.zh.json' : 'skills.json'
  const skills = JSON.parse(readFileSync(new URL('../examples/' + file, import.meta.url), 'utf8'))
  if (!skills || Array.isArray(skills) || typeof skills !== 'object') throw Error()
  for (const [id, skill] of Object.entries(skills)) {
    if (!/^[a-z0-9_-]+$/.test(id) || !['name', 'description', 'body'].every(
      key => typeof skill?.[key] === 'string' && skill[key].trim())) throw Error()
  }
  const token = process.env.CREWDESK_TOKEN
  const request = (route, init = {}) => fetch('http://127.0.0.1:' + port + '/api/' + route, {
    ...init, redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: { ...init.headers, ...(token ? { authorization: 'Bearer ' + token } : {}) },
  })
  const health = await request('health')
  if (!health.ok) throw Error()
  const info = await health.json()
  if (info.app !== 'CrewDesk' || info.skillInstall !== 'create-only-v1' ||
      typeof info.tokenRequired !== 'boolean' || (info.tokenRequired && !token)) throw Error()
  for (const [id, skill] of Object.entries(skills)) {
    const response = await request('team/skills/' + id, {
      method: 'PUT', headers: { 'Content-Type': 'application/json', 'If-None-Match': '*' },
      body: JSON.stringify(skill),
    })
    if (![200, 412].includes(response.status)) throw Error()
    console.log(response.status === 200 ? 'Added' : 'Kept existing', id)
  }
}

install().catch(() => {
  console.error('Installation stopped. Check the local CrewDesk version, port and access token.')
  process.exitCode = 1
})
