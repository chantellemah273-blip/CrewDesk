import assert from 'node:assert/strict'
import { execFile, fork } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import type { AppState } from '../shared/types.js'
import { canvasUrl } from '../client/src/canvas.js'
import { BotMemory } from './bot-memory.js'
import { toolEnvironment } from './providers/computer-tools.js'
import { createSkillLoader, runLocalTool } from './providers/localtools.js'
import { expandSkills } from './orchestrator.js'
import { openAiApiKey, runOpenAiTurn } from './providers/openai.js'
import { createPresetAgent, defaultTeam, parseProvider, parseTeam, TeamError } from './team.js'

function fixture(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), 'crewdesk-release-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

test('Render links open the intended HashRouter canvas without assuming a public studio exists', () => {
  assert.equal(canvasUrl('abc', undefined, 'localhost'), 'http://127.0.0.1:3310/#/canvas/abc')
  assert.equal(canvasUrl('abc/def', 'https://media.test/studio/', 'office.test'), 'https://media.test/studio/#/canvas/abc%2Fdef')
  assert.equal(canvasUrl('abc', undefined, 'office.test'), undefined)
  assert.equal(canvasUrl('abc', 'https://user@media.test', 'office.test'), undefined)
  assert.equal(canvasUrl('abc', 'file:///studio', 'localhost'), undefined)
})

async function startOffice(t: TestContext, token = '') {
  const root = mkdtempSync(path.join(tmpdir(), 'crewdesk-start-'))
  const dir = path.join(root, 'isolated')
  const child = fork(new URL('./index.js', import.meta.url), [], {
    silent: true, execArgv: [],
    env: {
      ...process.env, PORT: '0', HOST: '127.0.0.1', NODE_ENV: 'test', CREWDESK_DATA: dir,
      CREWDESK_TEAM: path.join(dir, 'team.json'), CREWDESK_TOKEN: token, OPENGROKBOT_TOKEN: '',
      DEEPSEEK_API_KEY: '', DEEPSEEK_VOICE_API_KEY: '', DASHSCOPE_API_KEY: '',
      MINIMAX_GATEWAY_URL: '', MINIMAX_STUDIO_URL: '', VOICE_SENSEVOICE_DIR: path.join(dir, 'unused'),
    },
  })
  const closed = once(child, 'close')
  t.after(async () => {
    child.kill()
    await closed
    rmSync(root, { recursive: true, force: true })
  })
  const [message] = await Promise.race([
    once(child, 'message', { signal: t.signal }),
    closed.then(() => { throw new Error('CrewDesk exited before binding a port') }),
  ]) as [{ type: string; port: number }]
  assert.equal(message.type, 'listening')
  const base = 'http://127.0.0.1:' + message.port
  const call = (route: string, init?: RequestInit) => fetch(base + route, { signal: t.signal, redirect: 'manual', ...init })
  return { dir, base, call }
}

test('First boot uses the shipped CrewDesk template, with no key, studio, or private workspace required', { timeout: 12000 }, async (t) => {
  const { call, dir } = await startOffice(t)
  const state = await (await call('/api/state')).json() as AppState
  assert.equal(state.team.company, 'CrewDesk')
  assert.equal(state.deepSeekConfigured, false)
  assert.deepEqual(state.team.agents.map((bot) => [bot.name, bot.shape, bot.isPrimary]), [['Assistant', 'whale', true]])
  assert.ok(existsSync(path.join(dir, 'team.json')))
  assert.equal(state.team.workspace, dir + '-workspace')
  assert.ok(existsSync(state.team.workspace))
  const brief = path.join(state.team.workspace, 'brief.txt')
  writeFileSync(brief, 'preview-ok')
  assert.equal(await (await call('/api/file?path=' + encodeURIComponent(brief))).text(), 'preview-ok')
  assert.equal((await call('/api/file?path=' + encodeURIComponent(path.join(dir, 'team.json')))).status, 404)
  assert.equal((await call('/api/minimax/models')).status, 503)
  const offline = await (await call('/api/minimax/health')).json() as { online: boolean; gatewayUrl: string }
  assert.equal(offline.online, false)
  assert.equal(offline.gatewayUrl, '')
  assert.equal((await call('/api/conversations/dm-zongmi/render', { method: 'POST' })).status, 503)
})

test('Requests from other sites cannot read or change a loopback office. Same-origin requests still work', { timeout: 12000 }, async (t) => {
  const { base, call } = await startOffice(t)
  const status = await new Promise((resolve, reject) => {
    const req = request(base + '/api/state', { headers: { host: 'unrelated.test' } }, (res) => {
      res.resume()
      resolve(res.statusCode)
    })
    req.on('error', reject)
    req.end()
  })
  assert.equal(status, 421)
  assert.equal((await call('/api/state', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403)
  const create = (origin: string) => call('/api/agents', {
    method: 'POST', headers: { origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: '文案' }),
  })
  assert.equal((await create('https://other.test')).status, 403)
  assert.equal((await create('null')).status, 403)
  assert.equal((await create(base)).status, 201)
  const response = await call('/api/state')
  assert.equal(response.headers.get('Cache-Control'), 'no-store')
  assert.deepEqual((await response.json() as AppState).team.agents.map((bot) => bot.name), ['Assistant', '文案'])
})

test('Local login takes POST only and creates a session distinct from the server credential', { timeout: 12000 }, async (t) => {
  const token = randomUUID()
  const { base, call } = await startOffice(t, token)
  const link = await call('/?token=' + token)
  assert.equal(link.status, 401)
  assert.equal(link.headers.get('set-cookie'), null)
  assert.ok(!(await link.text()).includes(token))
  const form = await call('/api/login')
  assert.equal(form.status, 200)
  assert.equal(form.headers.get('referrer-policy'), 'same-origin')
  assert.equal(link.headers.get('referrer-policy'), 'same-origin')
  assert.match(await form.text(), /method="post" action="\/api\/login"/)
  assert.equal((await call('/api/health')).status, 401)
  const signIn = (value: string) => call('/api/login', {
    method: 'POST', headers: { origin: base }, body: new URLSearchParams({ token: value }),
  })
  assert.equal((await signIn('invalid')).status, 401)
  const login = await signIn(token)
  assert.equal(login.status, 303)
  assert.equal(login.headers.get('location'), '/')
  const cookie = login.headers.get('set-cookie')!
  assert.match(cookie, /HttpOnly; SameSite=Strict/)
  assert.ok(!cookie.includes(token))
  assert.equal((await call('/api/state', { headers: { cookie: cookie.split(';')[0]! } })).status, 200)
  const health = await call('/api/health', { headers: { authorization: 'Bearer ' + token } })
  assert.deepEqual(await health.json(), { app: 'CrewDesk', tokenRequired: true, skillInstall: 'create-only-v1' })
})

test('Team snapshots omit secrets and changing an endpoint cannot carry over a masked key', { timeout: 12000 }, async (t) => {
  const { call } = await startOffice(t)
  const secret = randomUUID()
  const put = (route: string, body: object) => call(route, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  assert.equal((await put('/api/team/mcp/legacy', { type: 'stdio', command: 'fixture', env: { SECRET: secret } })).status, 200)
  assert.equal((await put('/api/team/providers/custom', { kind: 'openai', baseUrl: 'https://example.test/v1', apiKey: secret })).status, 200)
  const response = await (await call('/api/state')).text()
  assert.ok(!response.includes(secret))
  const first = JSON.parse(response) as AppState
  assert.deepEqual(first.team.mcpServers, {})
  assert.equal(first.team.providers.custom?.apiKey, '••••')
  assert.equal((await put('/api/team/providers/custom', { baseUrl: 'https://other.test/v1', apiKey: '••••' })).status, 200)
  const current = await (await call('/api/state')).json() as AppState
  assert.equal(current.team.providers.custom?.apiKey, undefined)
})

test('A configured compatible model is inherited by new Bots without assuming DeepSeek capabilities', async (t) => {
  const team = defaultTeam(fixture(t))
  const custom = { kind: 'openai', label: 'Fixture', baseUrl: 'http://127.0.0.1:11434/v1', models: ['fixture'] }
  const active = parseTeam({ ...team, providers: { custom }, agents: [{ ...team.agents[0], provider: 'custom', model: 'fixture' }] }, team.workspace)
  const { next, agent } = createPresetAgent(active, { name: '文案' })
  assert.deepEqual([agent.provider, agent.model], ['custom', 'fixture'])
  let received = false
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { model: string; thinking?: object; tools: { function: { name: string } }[] }
    assert.equal(url, custom.baseUrl + '/chat/completions')
    assert.equal(body.model, 'fixture')
    assert.equal(body.thinking, undefined)
    assert.ok(body.tools.some((tool) => tool.function.name === 'MessageBot'))
    assert.doesNotMatch(JSON.stringify(body), /MiniMaxDirector|MiniMaxGenerate|MiniMaxAssets|MiniMaxStatus|deepseek_web_search/)
    received = true
    return Response.json({ choices: [{ message: { content: '交稿了' } }] })
  })
  const result = await runOpenAiTurn({
    team: next, agent, provider: next.providers.custom!, signal: t.signal,
    conversation: { kind: 'dm', id: 'dm', name: '文案', memberIds: ['user', agent.id], messages: [], sessions: {} },
    handlers: { onDelta: () => {}, onActivity: () => {} }, collaboration: async () => 'ok',
    queueGenerate: () => { throw new Error('studio not configured') },
    queueDirector: () => { throw new Error('studio not configured') },
  })
  assert.equal(result.text, '交稿了')
  assert.ok(received)
})

test('Provider URLs cannot embed credentials and the default key stays with the official endpoint', (t) => {
  const before = process.env.DEEPSEEK_API_KEY
  t.after(() => {
    if (before === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = before
  })
  const key = randomUUID()
  process.env.DEEPSEEK_API_KEY = key
  const provider = (baseUrl: string) => parseProvider({ kind: 'openai', baseUrl })
  assert.equal(openAiApiKey(provider('https://api.deepseek.com/v1')), key)
  for (const url of ['http://api.deepseek.com', 'https://other.deepseek.com', 'https://api.deepseek.com:9443']) {
    assert.equal(openAiApiKey(provider(url)), undefined)
  }
  for (const url of ['https://user@example.test', 'https://example.test/?key=example', 'file:///foo']) {
    assert.throws(() => provider(url), TeamError)
  }
})

test('Tool subprocesses and ordinary file previews leave office credentials private', async (t) => {
  const root = fixture(t)
  const data = path.join(root, 'private')
  mkdirSync(data)
  const vault = new BotMemory(data, [path.join(root, 'config.json')])
  const settings = defaultTeam(root).settings
  const read = (file: string) => runLocalTool('read_file', { path: file }, root, true, t.signal, {
    settings, vault, onMedia: () => {}, onNotice: () => {},
  })
  for (const file of ['config.json', 'service.pem', '.env.local', '.npmrc', 'private/records.json']) {
    writeFileSync(path.join(root, file), 'fixture')
    await assert.rejects(read(file), /受保护/)
  }
  writeFileSync(path.join(root, 'brief.txt'), 'allowed')
  assert.match(await read('brief.txt'), /allowed/)
  assert.deepEqual(toolEnvironment({ PATH: 'bin', DEEPSEEK_API_KEY: 'x', CREWDESK_TOKEN: 'y', DASHSCOPE_API_KEY: 'z' }), { PATH: 'bin' })
})

test('Skill installation preserves matching IDs and names, and ordinary updates remain available', { timeout: 12000 }, async (t) => {
  const { call } = await startOffice(t)
  const read = async () => (await (await call('/api/state')).json() as AppState).team.skills
  const put = (id: string, name: string, body: string, createOnly = true) =>
    call('/api/team/skills/' + id, { method: 'PUT',
      headers: { 'content-type': 'application/json', ...(createOnly ? { 'If-None-Match': '*' } : {}) },
      body: JSON.stringify({ name, description: '自定义', body }) })
  assert.deepEqual(await read(), {})
  assert.equal((await put('shotlist', '分镜', '原配方')).status, 200)
  assert.equal((await put('shotlist', '新分镜', '替换正文')).status, 412)
  assert.equal((await put('other', '分镜', '重复显示名')).status, 412)
  assert.deepEqual(await read(), { shotlist: { name: '分镜', description: '自定义', body: '原配方' } })
  assert.equal((await put('shotlist', '分镜', '用户主动更新', false)).status, 200)
  assert.equal((await read()).shotlist?.body, '用户主动更新')
  const race = await Promise.all([put('new', '字幕', '版本一'), put('new', '字幕', '版本二')])
  assert.deepEqual(race.map((r) => r.status).sort(), [200, 412])
  assert.equal((await read()).new?.body, race[0].status === 200 ? '版本一' : '版本二')
})

test('The optional examples install twice on an isolated office, survive collisions and load on demand', { timeout: 16000 }, async (t) => {
  const token = randomUUID()
  const { call, base, dir } = await startOffice(t, token)
  const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' }
  const custom = { name: '我的配方', description: '保留我', body: '自定义核验方式' }
  assert.equal((await call('/api/team/skills/sourcecheck', { method: 'PUT', headers, body: JSON.stringify(custom) })).status, 200)
  const run = (secret: string, ...args: string[]) => promisify(execFile)(process.execPath,
    [fileURLToPath(new URL('../../scripts/install-example-skills.mjs', import.meta.url)), ...args],
    { cwd: dir, env: { ...process.env, NODE_ENV: 'test', PORT: new URL(base).port, CREWDESK_TOKEN: secret,
      OPENGROKBOT_TOKEN: '' }, windowsHide: true, signal: t.signal })
  await assert.rejects(run('wrong-secret'))
  for (let i = 0; i < 2; i++) {
    const { stdout } = await run(token, '--zh')
    assert.ok(!stdout.includes(token))
  }
  const { team } = await (await call('/api/state', { headers })).json() as AppState
  assert.deepEqual(Object.keys(team.skills).sort(), ['shotlist', 'sourcecheck', 'subtitles'])
  assert.deepEqual(team.skills.sourcecheck, custom)
  const load = createSkillLoader(team.skills, 2)
  assert.match(load('shotlist'), /360 帧/)
  assert.match(load('subtitles'), /00:00:00,958 --> 00:00:02,000/)
  assert.match(load('sourcecheck'), /上限/)
  assert.match(expandSkills(team, '/竖屏分镜 天台电影夜'), /360 帧/)
  assert.match(expandSkills(team, '/subtitles 23-48'), /银幕亮起/)
})

test('English skills are the default and a Chinese rerun preserves them', { timeout: 16000 }, async (t) => {
  const { base, call, dir } = await startOffice(t)
  for (const args of [[], ['--zh']]) {
    await promisify(execFile)(process.execPath,
      [fileURLToPath(new URL('../../scripts/install-example-skills.mjs', import.meta.url)), ...args],
      { cwd: dir, env: { PORT: new URL(base).port, CREWDESK_TOKEN: '' }, signal: t.signal, windowsHide: true })
  }
  const { team } = await (await call('/api/state')).json() as AppState
  assert.equal(team.settings.language, 'auto')
  assert.match(expandSkills(team, '/shotlist Movie night'), /360 frames/)
  assert.match(expandSkills(team, '/subtitles Opening'), /The screen lights up/)
  assert.match(expandSkills(team, '/sourcecheck Demo'), /Do not fabricate/)
})

test('Installer refuses old servers and redirects before writing', { timeout: 12000 }, async (t) => {
  const visits: string[] = []
  const server = createServer((req, res) => {
    visits.push(req.method + ' ' + req.url)
    if (visits.length === 2) res.writeHead(307, { location: '/redirect' })
    res.end(JSON.stringify({ app: 'CrewDesk', tokenRequired: false }))
  })
  server.listen(0, '127.0.0.1')
  t.after(() => { server.close() })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  for (let i = 0; i < 2; i++) {
    await assert.rejects(promisify(execFile)(process.execPath,
      [fileURLToPath(new URL('../../scripts/install-example-skills.mjs', import.meta.url))],
      { env: { PORT: String(address.port), CREWDESK_TOKEN: '' }, windowsHide: true, signal: t.signal }))
  }
  assert.deepEqual(visits, ['GET /api/health', 'GET /api/health'])
})
