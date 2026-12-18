import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { WebSocket } from 'ws'
import type { AppState, Attachment, Message, Routine } from '../shared/types.js'
import { isSafeOpenFile, purgeConversationUploads, purgeOrphanUploads } from './files.js'
import { runLocalTool } from './providers/localtools.js'
import { Routines } from './routines.js'
import { Store } from './store.js'
import { parseTeam } from './team.js'
import { VoiceRecords } from './voice-records.js'

function testDirectory(t: TestContext): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'grokbot-cleanup-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function writeFixture(root: string, relative: string, content = 'fixture'): string {
  const file = path.join(root, relative)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, content)
  return file
}

function uploadFixture(uploads: string, relative: string, ageMs = 0): Attachment {
  const file = writeFixture(uploads, relative)
  const time = new Date(Date.now() - ageMs)
  utimesSync(file, time, time)
  return { path: file, name: path.basename(file), mime: 'image/png', size: 7 }
}

function fixtureTeam(workspace: string, ids: string[]) {
  return parseTeam({ workspace, skills: {}, agents: ids.map((id) => ({
    id, name: id, provider: 'deepseek', role: 'test', color: '#fff', personality: 'test',
  })) }, workspace)
}

test('seeding removes orphan DM and Bot DM files while keeping live threads', (t) => {
  const dir = testDirectory(t)
  const initial = new Store(dir)
  initial.seed(fixtureTeam(dir, ['keep', 'peer', 'gone']))
  const droppedThread = initial.getBotThread('keep', 'gone')
  const keptThread = initial.getBotThread('keep', 'peer')
  const file = (id: string) => path.join(dir, 'conversations', id + '.json')
  const removedIds = ['dm-gone', droppedThread.id]
  for (const id of removedIds) assert.ok(existsSync(file(id)))
  const restarted = new Store(dir)
  restarted.seed(fixtureTeam(dir, ['keep', 'peer']))
  for (const id of removedIds) {
    assert.equal(restarted.get(id), undefined)
    assert.equal(existsSync(file(id)), false)
  }
  for (const id of ['dm-keep', 'dm-peer', keptThread.id]) assert.ok(existsSync(file(id)))
})

test('upload cleanup honors the grace period, retained references and the real upload root', (t) => {
  const dir = testDirectory(t)
  const uploads = path.join(dir, 'uploads')
  const expired = uploadFixture(uploads, 'old/nested/orphan.png', 30_000)
  const retained = uploadFixture(uploads, 'other/used.png', 30_000)
  const recent = uploadFixture(uploads, 'draft/new.png')
  const outside = uploadFixture(dir, 'outside/personal.png', 30_000)
  const junction = path.join(uploads, 'linked')
  symlinkSync(path.dirname(outside.path), junction, 'junction')

  purgeOrphanUploads(uploads, [retained], 10_000)
  assert.equal(existsSync(path.join(uploads, 'old')), false)
  for (const file of [recent, retained, outside]) assert.ok(existsSync(file.path))
  assert.equal(existsSync(expired.path), false)

  const linkedPath = path.join(junction, outside.name)
  purgeConversationUploads(uploads, new Set(['linked', '../outside']), [outside, { ...outside, path: linkedPath }], [])
  assert.equal(readFileSync(outside.path, 'utf8'), 'fixture')
})

test('the OS opener allows viewable files and denies scripts, programs and shortcuts', () => {
  for (const extension of ['.PNG', '.pdf', '.md', '.html', '.zip']) assert.equal(isSafeOpenFile('file' + extension), true)
  for (const extension of ['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.ps1', '.sh', '.py', '.bat', '.cmd', '.vbs',
    '.hta', '.exe', '.msi', '.lnk', '']) assert.equal(isSafeOpenFile('file' + extension), false)
})

test('both URL tools block the app and proxy ports, including redirects, while allowing the workbench', async (t) => {
  const settings = { PORT: process.env.PORT, PROXY_PORT: process.env.PROXY_PORT }
  t.after(() => {
    for (const [name, value] of Object.entries(settings)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })
  delete process.env.PORT
  delete process.env.PROXY_PORT
  const fetchMock = t.mock.method(globalThis, 'fetch', async (url: URL) => url.pathname === '/redirect'
    ? Response.redirect('http://127.0.0.1:3321/api/state') : new Response('workbench'))
  for (const name of ['FetchUrl', 'fetch_url']) {
    const run = (port: number, route = '/health') =>
      runLocalTool(name, { url: `http://127.0.0.1:${port}${route}` }, '.', false, t.signal)
    await assert.rejects(run(3320), /专用工具/)
    await assert.rejects(run(3321), /专用工具/)
    assert.match(await run(3308), /workbench/)
    await assert.rejects(run(3308, '/redirect'), /专用工具/)
  }
  assert.equal(fetchMock.mock.callCount(), 4)
  process.env.PROXY_PORT = '3335'
  await assert.rejects(runLocalTool('FetchUrl', { url: 'http://127.0.0.1:3335/' }, '.', false, t.signal), /专用工具/)
})

test('HTTP clear and delete remove persisted conversation data, stop active work and keep shared files', { timeout: 15_000 }, async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'grokbot-cleanup-'))
  const uploads = path.join(dir, 'uploads')
  const team = fixtureTeam(dir, ['alpha', 'beta'])
  const teamFile = writeFixture(dir, 'team.json', JSON.stringify(team))
  const store = new Store(dir)
  store.seed(team)
  const dm = 'dm-alpha'
  const other = 'dm-beta'
  const group = store.createGroup('cleanup', ['alpha']).id
  const aged = 15 * 60_000
  const dmImage = uploadFixture(uploads, dm + '/nested/clear.png', aged)
  const sharedImage = uploadFixture(uploads, dm + '/shared.png', aged)
  const dmVoiceImage = uploadFixture(uploads, 'voice-files/dm/receipt.png', aged)
  const groupImage = uploadFixture(uploads, group + '/nested/delete.png', aged)
  const groupShared = uploadFixture(uploads, group + '/shared.png', aged)
  const groupVoiceImage = uploadFixture(uploads, 'voice-files/group/receipt.png', aged)
  const orphan = uploadFixture(uploads, 'orphan/old.png', aged)
  const draft = uploadFixture(uploads, 'draft/new.png')
  for (const [id, attachments] of [[dm, [dmImage, sharedImage]], [group, [groupImage, groupShared]], [other, [sharedImage]]] as const) {
    store.addMessage(id, { id: randomUUID(), conversationId: id, authorId: 'user', status: 'done',
      createdAt: Date.now(), text: 'fixture', attachments: [...attachments] })
  }
  const voice = new VoiceRecords(dir, store)
  const voiceFixture = (id: string, botId: string, attachments: Attachment[]) => {
    const record = voice.create(randomUUID(), id, botId)
    record.rounds.push({ id: randomUUID(), at: Date.now(), user: 'fixture', played: [],
      receipts: [{ id: randomUUID(), kind: 'render', label: 'fixture', status: 'completed', attachments }] })
    voice.finish(record, Date.now())
    return path.join(dir, 'voice', record.id + '.json')
  }
  const dmVoice = voiceFixture(dm, 'alpha', [dmVoiceImage])
  const groupVoice = voiceFixture(group, 'alpha', [groupVoiceImage])
  const keptVoice = voiceFixture(other, 'beta', [groupShared])
  const routines = new Routines(dir, async () => ({}))
  for (const conversationId of [group, other]) routines.createFromBot({
    id: conversationId, conversationId, agentId: 'alpha', createdByBotId: 'alpha',
    name: 'cleanup routine', instruction: 'fixture', cron: '', runAt: Date.now() + 60_000,
  })
  const vaultFiles = ['memory.md', 'projects/fixture.md', 'logs/2026-01-01.md']
    .map((relative) => writeFixture(dir, 'bots/alpha/' + relative, relative))
  const scripts = ['.js', '.ps1'].map((extension) => writeFixture(dir, 'blocked' + extension))

  const upstream = createServer()
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const address = upstream.address()
  assert.ok(address && typeof address !== 'string')
  const child = spawn(process.execPath, [fileURLToPath(new URL('./index.js', import.meta.url))], {
    windowsHide: true,
    env: { ...process.env, NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', CREWDESK_TOKEN: '', OPENGROKBOT_TOKEN: '',
      CREWDESK_DATA: dir, CREWDESK_TEAM: teamFile, DEEPSEEK_VOICE_API_KEY: 'test-fixture',
      VOICE_SENSEVOICE_DIR: path.join(dir, 'unused-asr'), MINIMAX_GATEWAY_URL: `http://127.0.0.1:${address.port}` },
  })
  const closed = once(child, 'exit')
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
  t.after(async () => {
    child.kill()
    await closed
    upstream.closeAllConnections()
    upstream.close()
    rmSync(dir, { recursive: true, force: true })
  })
  let base = ''
  let stdout = ''
  for await (const chunk of child.stdout) {
    stdout += String(chunk)
    base = /online at (http:\/\/127\.0\.0\.1:\d+)/.exec(stdout)?.[1] ?? ''
    if (base) break
  }
  assert.ok(base, stderr)
  const request = (route: string, method = 'GET', body?: object) => fetch(base + route, {
    method, signal: t.signal, ...(body && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  })
  const succeed = async (route: string, method = 'GET', body?: object) => {
    const response = await request(route, method, body)
    assert.ok(response.ok, `${route}: ${response.status} ${response.ok ? '' : await response.text()}`)
    return response
  }
  const storedMessages = (id: string) => (JSON.parse(readFileSync(path.join(dir, 'conversations', id + '.json'), 'utf8')) as { messages: Message[] }).messages
  assert.equal(existsSync(orphan.path), false)
  for (const { path: file } of [dmImage, dmVoiceImage, groupVoiceImage, groupShared, draft]) assert.ok(existsSync(file))

  const socket = new WebSocket(base.replace(/^http/, 'ws') + '/api/voice/socket', { origin: base })
  t.after(() => socket.terminate())
  await once(socket, 'open', { signal: t.signal })
  const ready = once(socket, 'message', { signal: t.signal })
  socket.send(JSON.stringify({ type: 'start', callId: randomUUID(), conversationId: dm, botId: 'alpha' }))
  assert.match(String((await ready)[0]), /"type":"ready"/)
  const voiceClosed = once(socket, 'close', { signal: t.signal })
  await succeed(`/api/conversations/${dm}/clear-context`, 'POST')
  assert.equal((await voiceClosed)[0], 1000)
  assert.deepEqual(storedMessages(dm), [])
  for (const file of [dmImage.path, dmVoiceImage.path, dmVoice, path.dirname(dmImage.path)]) assert.equal(existsSync(file), false)
  assert.ok(existsSync(sharedImage.path))
  assert.deepEqual(vaultFiles.map((file) => readFileSync(file, 'utf8')), ['memory.md', 'projects/fixture.md', 'logs/2026-01-01.md'])

  await succeed('/api/team/settings', 'PUT', { settings: { clearContextPurgesMessages: false } })
  await succeed(`/api/conversations/${other}/clear-context`, 'POST')
  assert.ok(storedMessages(other).some((message) => message.attachments?.[0]?.path === sharedImage.path))
  assert.ok(existsSync(keptVoice))

  const startRender = async (id: string) => {
    const [[, pending]] = await Promise.all([
      once(upstream, 'request', { signal: t.signal }),
      succeed(`/api/conversations/${id}/render`, 'POST', { task: 'cancel this render', kind: 'image' }),
    ])
    assert.ok(pending instanceof ServerResponse)
    return pending
  }
  const groupRender = await startRender(group)
  const otherRender = await startRender(other)
  const cancelled = once(groupRender, 'close', { signal: t.signal })
  await succeed(`/api/conversations/${group}`, 'DELETE')
  await cancelled
  const persisted = JSON.parse(readFileSync(path.join(dir, 'routines.json'), 'utf8')) as Routine[]
  assert.deepEqual(persisted.map((routine) => routine.id), [other])
  const state = await (await succeed('/api/state')).json() as AppState
  assert.ok(state.conversations.every((conversation) => conversation.id !== group))
  for (const file of [path.join(dir, 'conversations', group + '.json'), groupImage.path, path.dirname(groupImage.path),
    groupVoice, groupVoiceImage.path]) assert.equal(existsSync(file), false)
  for (const file of [keptVoice, groupShared.path, sharedImage.path]) assert.ok(existsSync(file))

  assert.equal(otherRender.destroyed, false)
  const otherCancelled = once(otherRender, 'close', { signal: t.signal })
  await succeed(`/api/conversations/${other}/clear`, 'POST')
  await otherCancelled
  assert.deepEqual(storedMessages(other), [])
  for (const file of [keptVoice, groupShared.path, sharedImage.path, path.join(uploads, group), path.join(uploads, dm)]) {
    assert.equal(existsSync(file), false)
  }
  for (const file of scripts) {
    const response = await request('/api/open', 'POST', { path: file })
    assert.equal(response.status, 400)
    await response.body?.cancel()
  }
})
