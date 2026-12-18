import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import fs, { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { Approvals } from './approvals.js'
import { Memory } from './memory.js'
import { Orchestrator } from './orchestrator.js'
import { Store } from './store.js'
import { WebSocket } from 'ws'
import { VoiceRecords, voiceWriteId } from './voice-records.js'
import { VoiceCalls, voiceText } from './voice.js'
import { attachVoiceSocket, VOICE_PATH } from './voice-socket.js'
import { createPresetAgent, defaultTeam } from './team.js'
import { namedVoiceTask, voiceActionAgreement, voiceBrief, voiceDispatchIntent, voiceEcho, voiceProgressQuestion, voiceTaskClaim, voiceTopicWords, VOICE_SPOKEN_LIMIT } from './voice-language.js'
import type { VoiceRound } from '../shared/voice.js'
import type { Message } from '../shared/types.js'

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

test('A short Chinese project name remains searchable while a generic progress check has no topic', () => {
  assert.ok(voiceTopicWords('星港查完了吗？').includes('星港'))
  assert.ok(voiceTopicWords('霁屿查完了吗？').includes('霁屿'))
  assert.deepEqual(voiceTopicWords('刚才那个项目查完了吗？'), [])
})

test('Voice details survive an interrupted process without leaking a transcript or duplicating the timeline marker', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'grok-voice-records-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new Store(dir)
  const chat = store.createGroup('测试对话', ['bot'])
  const records = new VoiceRecords(dir, store)
  const id = randomUUID()
  const record = records.create(id, chat.id, 'bot')
  const round: VoiceRound = { id: randomUUID(), at: record.startedAt + 1, user: '只在详情里存在的转写',
    interrupted: true, reply: '第一句。第二句。', played: [{ text: '第一句。', ms: 300, complete: true }], receipts: [] }
  record.rounds.push(round)
  records.save(record)
  assert.equal(records.detail(chat, id), undefined)
  const action = voiceWriteId(round.id, 'handoff', ['peer', '验收'])
  const thread = store.getBotThread('bot', 'peer')
  const context = records.context(chat, record, round)
  context.receipt({ id: action, kind: 'handoff', label: '派活', status: 'scheduled', botId: 'peer',
    messageId: action, conversationId: thread.id })
  store.addMessage(thread.id, { id: action, conversationId: thread.id, authorId: 'bot', status: 'done', createdAt: Date.now(), text: '验收' }, true)
  store.addMessage(thread.id, { id: 'finished', conversationId: thread.id, authorId: 'peer', handoffSourceId: action,
    status: 'done', createdAt: Date.now(), text: '验收完成' }, true)
  records.flushAll()
  const fresh = new Store(dir)
  const restored = new VoiceRecords(dir, fresh)
  const conversation = fresh.get(chat.id)!
  assert.equal(conversation.messages.length, 1)
  assert.equal(conversation.messages[0]?.id, id)
  assert.ok(conversation.messages[0]?.voiceCall)
  assert.doesNotMatch(JSON.stringify(conversation.messages), /只在详情里存在/)
  assert.equal(restored.detail(conversation, id)?.rounds[0]?.receipts[0]?.status, 'completed')
  assert.equal(restored.detail(conversation, id)?.rounds[0]?.receipts[0]?.resultId, 'finished')
  assert.equal(restored.search('只在详情').length, 1)
  const history = restored.historyForChat(conversation)
  assert.match(history[1]?.text ?? '', /第一句/)
  assert.match(history[1]?.text ?? '', /验收完成/)
  assert.doesNotMatch(history[1]?.text ?? '', /第二句/)
  new VoiceRecords(dir, fresh)
  assert.equal(fresh.get(chat.id)?.messages.length, 1)
  fresh.clear(chat.id)
  restored.purge(chat.id)
  assert.equal(restored.search('只在详情').length, 0)
  assert.equal(restored.read(id), undefined)
})

test('Voice research runs independently, feeds text progress, and syncs a verifiable result and memory', { timeout: 4000 }, async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'grok-voice-research-'))
  const { next: team, agent: bot } = createPresetAgent(defaultTeam(dir), { name: '信息搜集' })
  team.providers.deepseek = { kind: 'openai', label: 'relay', baseUrl: 'http://relay.test' }
  const store = new Store(dir)
  store.seed(team)
  const chat = store.get('dm-' + bot.id)!
  const records = new VoiceRecords(dir, store)
  const record = records.create(randomUUID(), chat.id, bot.id)
  const memory = new Memory(dir)
  const announcement: string[] = []
  const orchestrator = new Orchestrator(() => team, store, new Approvals(), memory, () => false, {
    voiceHistory: (conversation) => records.historyForChat(conversation, record.endedAt ? undefined : record),
    announceWhenIdle: (id, text) => { assert.equal(id, chat.id); announcement.push(text) },
  })
  t.after(() => { orchestrator.stop(chat.id); records.flushAll(); store.flushAll(); rmSync(dir, { recursive: true, force: true }) })
  const addRound = (user: string) => {
    const round: VoiceRound = { id: randomUUID(), at: store.nextMessageAt(chat.id), user, played: [], receipts: [] }
    record.rounds.push(round)
    records.save(record)
    records.publish(record)
    return round
  }
  const speak = async (round: VoiceRound, signal = new AbortController().signal) => {
    const reply = await orchestrator.runVoice(chat.id, bot, round, records.context(chat, record, round), signal)
    round.reply = reply
    round.repliedAt = store.nextMessageAt(chat.id)
    records.save(record)
    return reply
  }
  const report = '国内 Go 档是 49 元每月。完整资料包含 Explore、Build 与 Scale。'
  const url = 'https://www.minimax.cn/m-plan'
  const encoder = new TextEncoder()
  let requestSignal: AbortSignal | null | undefined
  let release: (() => void) | undefined
  let sawVoiceInText = false
  const serverToolCalls = [{ calls: [{ action: { queries: ['MiniMax 订阅档位 2026'] } }] }]
  const until = async (predicate: () => boolean) => {
    for (let attempt = 0; attempt < 300 && !predicate(); attempt++) await delay(5)
    assert.ok(predicate())
  }
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { stream?: boolean; tools?: { type: string; function?: { name: string } }[];
      thinking: { type: string }; reasoning_effort?: string; messages: { role: string; content: string }[] }
    const prompt = body.messages[1]?.content ?? ''
    if (!body.stream) {
      const data = JSON.parse(prompt) as { recentChat: { text: string }[]; liveTaskStatus: ReturnType<Orchestrator['liveTaskSnapshot']> }
      sawVoiceInText = data.recentChat.some(({ text }) => text === '现在他的订阅档位有')
      assert.ok(data.liveTaskStatus.backgroundTasks[0]?.recentActivity.includes('搜索「MiniMax 订阅档位 2026」'))
      return Response.json({ choices: [{ message: { content: '{"reply":"还在搜 MiniMax 的订阅档位。","queueTask":false}' } }] })
    }
    assert.equal(body.thinking.type, 'enabled')
    assert.equal(body.reasoning_effort, 'high')
    assert.ok(body.tools?.some(({ type }) => type === 'deepseek_web_search'))
    assert.ok(body.tools?.every((tool) => tool.type !== 'function'))
    assert.match(prompt, /MiniMax 是这轮的话题[\s\S]*现在他的订阅档位有/u)
    requestSignal = init.signal
    return new Response(new ReadableStream({ start(stream) {
      const push = (event: object) => stream.enqueue(encoder.encode('data: ' + JSON.stringify(event) + '\n\n'))
      push({ choices: [{ delta: { server_tool_calls: serverToolCalls } }] })
      release = () => {
        push({ choices: [{ delta: { content: report, server_tool_calls: [{ calls: [{ page: { url, title: 'M Plan 官网' } }] }] }, finish_reason: 'stop' }] })
        stream.close()
      }
    } }), { headers: { 'content-type': 'text/event-stream' } })
  })
  addRound('MiniMax 是这轮的话题')
  const task = addRound('现在他的订阅档位有')
  const front = new AbortController()
  const ack = await speak(task, front.signal)
  assert.match(ack, /查完发到聊天/u)
  assert.ok([...ack].length <= 35)
  assert.equal(task.receipts[0]?.status, 'scheduled')
  assert.equal(records.detail(chat, record.id)?.rounds.at(-1)?.user, task.user)
  assert.equal(chat.messages.find((message) => message.id === record.id)?.voiceCall?.active, true)
  front.abort()
  await until(() => !!orchestrator.liveTaskSnapshot(chat.id, bot.id).backgroundTasks[0]?.recentActivity.length)
  orchestrator.post(chat.id, '进度呢？')
  await until(() => chat.messages.some((message) => message.text === '还在搜 MiniMax 的订阅档位。'))
  assert.equal(sawVoiceInText, true)
  for (const question of ['找到哪里了', '没找到吗', '你查不到吗']) {
    assert.match(await speak(addRound(question)), /搜索「MiniMax 订阅档位 2026」/u)
  }
  assert.equal(requestSignal?.aborted, false)
  release?.()
  await until(() => task.receipts[0]?.status === 'completed')
  const receipt = task.receipts[0]!
  const final = chat.messages.find((message) => message.id === receipt.chatMessageId)
  assert.equal(final?.text, report)
  assert.equal(final.citations?.[0]?.url, url)
  assert.deepEqual(receipt.citations, final.citations)
  assert.equal(announcement.length, 1)
  assert.match(announcement[0]!, /Go 档是 49 元每月，详情在聊天/u)
  assert.match(await speak(addRound('查完了吗？')), /Go 档是 49 元每月，详情在聊天/u)
  records.finish(record, Date.now())
  assert.equal(chat.messages.find((message) => message.id === record.id)?.voiceCall?.active, undefined)
  assert.doesNotMatch(records.historyForChat(chat).map((item) => item.text).join('\n'), /完整资料包含 Explore/u)
  assert.equal(records.detail(chat, record.id)?.rounds[1]?.receipts[0]?.text, report)
  const log = memory.vault(bot.id).logs.map((date) => memory.readLog(bot.id, date)).join('\n')
  assert.match(log, /现在他的订阅档位有[\s\S]*\[语音\] 我去核对最新资料/u)
  assert.match(log, /\[语音任务\] 国内 Go 档是 49 元每月/u)
})

test('Named voice handoff delivers after hangup and a cleared source rejects a late result', { timeout: 4000 }, async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'grok-voice-handoff-'))
  const { next: team, agent: worker } = createPresetAgent(defaultTeam(dir), { name: '信息搜集' })
  team.providers.deepseek = { kind: 'openai', label: 'relay', baseUrl: 'http://relay.test' }
  const bot = team.agents.find((agent) => agent.isPrimary)!
  const store = new Store(dir)
  store.seed(team)
  const chat = store.get('dm-' + bot.id)!
  const records = new VoiceRecords(dir, store)
  const memory = new Memory(dir)
  const orchestrator = new Orchestrator(() => team, store, new Approvals(), memory, () => false, {})
  t.after(() => { orchestrator.stop(chat.id); records.flushAll(); store.flushAll(); rmSync(dir, { recursive: true, force: true }) })
  const running: { finish: (res: Response) => void; signal?: AbortSignal | null }[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => await new Promise<Response>((finish) => {
    running.push({ finish, signal: init.signal })
  }))
  const ask = async (user: string, record = records.create(randomUUID(), chat.id, bot.id)) => {
    const round: VoiceRound = { id: randomUUID(), at: store.nextMessageAt(chat.id), user, played: [], receipts: [] }
    record.rounds.push(round)
    records.save(record)
    const text = await orchestrator.runVoice(chat.id, bot, round, records.context(chat, record, round), new AbortController().signal)
    return { round, record, text }
  }
  const until = async (predicate: () => boolean) => {
    for (let attempt = 0; attempt < 300 && !predicate(); attempt++) await delay(5)
    assert.ok(predicate())
  }
  const url = 'https://source.example/official'
  const result = () => Response.json({ choices: [{ message: { content: '核对完成，官方文件确认价格为 49 元。', citations: [url] }, finish_reason: 'stop' }] })
  const named = await ask('让信息搜集查一下正式价格')
  assert.equal(named.text, '已交给信息搜集处理。')
  assert.equal(named.round.receipts[0]?.botId, worker.id)
  records.finish(named.record, Date.now())
  await until(() => running.length === 1)
  running[0]?.finish(result())
  await until(() => named.round.receipts[0]?.status === 'completed')
  const delivered = chat.messages.find((message) => message.id === named.round.receipts[0]?.chatMessageId)
  assert.equal(delivered?.citations?.[0]?.url, url)
  assert.match(delivered?.text ?? '', /49 元/u)
  assert.ok(records.detail(chat, named.record.id)?.rounds[0]?.receipts[0]?.chatMessageId)

  const stopped = await ask('查一下另外的官网价格')
  await until(() => running.length === 2)
  assert.match((await ask('别查了', stopped.record)).text, /已停止后台任务/u)
  assert.equal(stopped.round.receipts[0]?.status, 'cancelled')
  assert.equal(running[1]?.signal?.aborted, true)
  running[1]?.finish(result())
  const pending = await ask('现在第二个产品订阅价格多少')
  await until(() => running.length === 3)
  store.clearContext(chat.id)
  store.clear(chat.id)
  running[2]?.finish(result())
  await until(() => !orchestrator.isBusy(chat.id))
  assert.equal(pending.round.receipts[0]?.chatMessageId, undefined)
  assert.equal(chat.messages.length, 0)
})

test('Voice updates coalesce and retry Windows file locks without rejecting live updates', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'grok-voice-writes-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const store = new Store(dir)
  const chat = store.createGroup('合并写测试', ['bot'])
  const records = new VoiceRecords(dir, store)
  const record = records.create(randomUUID(), chat.id, 'bot')
  const file = path.join(dir, 'voice', record.id + '.json')
  const persisted = () => JSON.parse(readFileSync(file, 'utf8')) as { metrics: { uploadedMs: number }; endedAt?: number }
  const nativeRename = fs.renameSync
  const lockErrors = ['EPERM', 'EACCES', 'EBUSY']
  const rename = t.mock.method(fs, 'renameSync', (from: string, to: string) => {
    const code = to === file ? lockErrors.shift() : undefined
    if (code) throw Object.assign(new Error('模拟 Windows 文件锁'), { code })
    nativeRename(from, to)
  })
  syncBuiltinESMExports()
  t.after(() => { rename.mock.restore(); syncBuiltinESMExports() })
  record.metrics.uploadedMs = 10
  records.save(record)
  record.metrics.uploadedMs = 20
  records.save(record)
  t.mock.timers.tick(249)
  assert.equal(rename.mock.callCount(), 0)
  assert.equal(persisted().metrics.uploadedMs, 0)
  assert.equal(records.read(record.id)?.metrics.uploadedMs, 20)
  t.mock.timers.tick(1)
  assert.equal(rename.mock.callCount(), 1)
  record.metrics.uploadedMs = 30
  records.save(record)
  t.mock.timers.tick(75)
  t.mock.timers.tick(150)
  assert.equal(persisted().metrics.uploadedMs, 0)
  t.mock.timers.tick(300)
  assert.equal(rename.mock.callCount(), 4)
  assert.equal(persisted().metrics.uploadedMs, 30)

  record.rounds.push({ id: randomUUID(), at: Date.now(), user: '结束测试', receipts: [], played: [] })
  records.save(record)
  records.finish(record, Date.now())
  const finishedWrites = rename.mock.callCount()
  assert.ok(persisted().endedAt)
  assert.equal(new Store(dir).get(chat.id)?.messages.at(-1)?.id, record.id)
  t.mock.timers.tick(1000)
  assert.equal(rename.mock.callCount(), finishedWrites)

  const empty = records.create(randomUUID(), chat.id, 'bot')
  records.touch(empty)
  records.finish(empty, Date.now())
  const purged = records.create(randomUUID(), chat.id, 'bot')
  records.touch(purged)
  records.purge(chat.id)
  records.flushAll()
  t.mock.timers.tick(1000)
  assert.equal(existsSync(path.join(dir, 'voice', empty.id + '.json')), false)
  assert.equal(existsSync(path.join(dir, 'voice', purged.id + '.json')), false)
  assert.equal(existsSync(file), false)
})

test('Store coalesces frequent updates and persists structural edits before returning', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'grok-store-writes-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const store = new Store(dir)
  const team = defaultTeam(dir)
  store.seed(team)
  const id = 'dm-zongmi'
  store.setSession(id, 'zongmi', 'one')
  t.mock.timers.tick(100)
  store.setSession(id, 'zongmi', 'two')
  t.mock.timers.tick(199)
  assert.deepEqual(new Store(dir).get(id)?.sessions, {})
  t.mock.timers.tick(1)
  assert.equal(new Store(dir).get(id)?.sessions.zongmi, 'two')
  store.clearSession(id, 'zongmi')
  store.flushAll()
  assert.deepEqual(new Store(dir).get(id)?.sessions, {})
  const group = store.createGroup('并发写测试', ['zongmi', 'unknown'])
  store.seed(team)
  assert.deepEqual(new Store(dir).get(group.id)?.memberIds, ['user', 'zongmi'])
  store.setSession(group.id, 'zongmi', 'pending')
  store.delete(group.id)
  t.mock.timers.tick(500)
  store.flushAll()
  assert.equal(new Store(dir).get(group.id), undefined)
})

test('Voice sanitization removes code, reasoning markup and media URLs from spoken text', () => {
  assert.equal(voiceText('<think>内部分析</think>**完成。**\n\n[说明](https://example.test/)\n```js\nsecret\n```'), '完成。说明。')
})

test('Voice reads one informative sentence while keeping the full report available', () => {
  const report = '好的。剧场排期每周更新。' + '完整证据、数据、来源和处理步骤。'.repeat(15)
  assert.equal(voiceBrief(report), '剧场排期每周更新。')
  assert.ok([...voiceBrief('重点'.repeat(40))].length <= VOICE_SPOKEN_LIMIT)
})

test('ASR verification distinguishes a genuine handoff from an ambiguous or echo fragment', () => {
  const names = ['总秘', '信息搜集', '编程bot']
  assert.equal(voiceDispatchIntent('让信息搜集先核对数据，等查完只告诉我结果'), true)
  assert.equal(voiceDispatchIntent('哇，窗边有朵蓝色的花？'), false)
  assert.deepEqual(namedVoiceTask('请教信息搜集查一下验收问题三加四等于几只回答答案', names),
    { name: '信息搜集', request: '查一下验收问题三加四等于几只回答答案' })
  assert.equal(namedVoiceTask('让信息搜集查个东西', names), undefined)
  assert.equal(voiceProgressQuestion('呃，他不是已经查完了吗？'), true)
  assert.equal(voiceActionAgreement('叫信息收集 B O T 查一下每周排期', '叫信息搜集查一下每周排期', names), true)
  assert.equal(voiceActionAgreement('让信息搜集查 9 点更新记录', '让信息搜集查 8 点更新记录', names), false)
  assert.equal(voiceActionAgreement('让信息搜集查九点更新记录', '让信息搜集查9点更新记录', names), true)
  assert.equal(voiceActionAgreement('让信息搜集查九点更新记录', '让信息搜集查八点更新记录', names), false)
  assert.equal(voiceActionAgreement('让信息搜集查每周排期', '让编程bot查每周排期', names), false)
  assert.equal(voiceEcho('剧场在每周五开放预约', '已核实剧场在每周五开放预约。'), true)
  assert.equal(voiceEcho('等下，谁在查呀？', '已核实剧场在每周五开放预约。'), false)
  assert.equal(voiceTaskClaim('我只收到派活回执，还没拿到信息搜集的完整答复。'), true)
  assert.equal(voiceTaskClaim('我能帮你查资料，也可以转给其他同事。'), false)
})

test('Voice greets without replaying stale status and checks the live receipt for progress', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'grok-voice-progress-'))
  const team = defaultTeam(dir)
  const bot = team.agents.find((item) => item.isPrimary)!
  const store = new Store(dir)
  store.seed(team)
  const conversation = store.get('dm-' + bot.id)!
  const records = new VoiceRecords(dir, store)
  t.after(() => { records.flushAll(); store.flushAll(); rmSync(dir, { recursive: true, force: true }) })
  const record = records.create(randomUUID(), conversation.id, bot.id)
  const add = (user: string): VoiceRound => {
    const round = { id: randomUUID(), at: record.startedAt + record.rounds.length + 1, user, played: [], receipts: [] }
    record.rounds.push(round)
    records.save(record)
    return round
  }
  const handoff = add('请让信息搜集去查一下')
  const origin = records.context(conversation, record, handoff)
  origin.receipt({ id: 'research', kind: 'handoff', label: '信息搜集', status: 'completed', text: '7' })
  const orchestrator = new Orchestrator(() => team, store, new Approvals(),
    new Memory(dir), () => false)
  const run = (round: VoiceRound) => orchestrator.runVoice(conversation.id, bot, round, records.context(conversation, record, round), new AbortController().signal)
  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ choices: [{ message: { content: '我只收到派活回执，还没拿到信息搜集的完整答复。' }, finish_reason: 'stop' }] }))
  assert.equal(await run(add('喂，你听得到我吗')), '我在，听得到。')
  assert.equal(await run(add('刚才那项已经查完了吗')), '查完了，答案是7。')
  assert.equal(await run(add('哇，窗边有朵蓝色的花')), '这句我没拿到可确认的答复。')
  assert.equal(fetch.mock.callCount(), 1)
})

test('Voice separates a completed report from an unsupported follow-up and reads a linked worker result before the recap', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'grok-voice-legacy-status-'))
  const team = defaultTeam(dir)
  const bot = team.agents.find((item) => item.isPrimary)!
  const store = new Store(dir)
  store.seed(team)
  const chat = store.get('dm-' + bot.id)!
  const thread = store.getBotThread(bot.id, 'researcher')
  const at = Date.now() - 180_000
  const add = (id: string, authorId: string, text: string, when: number, extra?: Partial<Message>) =>
    store.addMessage(chat.id, { id, authorId, text, createdAt: at + when, conversationId: chat.id, status: 'done', ...extra })
  add('user-original', 'user', '查一下星光剧场的座位', 0)
  add('relay-original', bot.id, '', 5000, { botRelay: { fromBotId: bot.id, targets: [{ botId: 'researcher', threadId: thread.id }] } })
  add('handoff-reply-relay-original-researcher', bot.id, '剧场座位表已整理完毕。', 46000)
  add('user-followup', 'user', '查周末场次', 75000)
  add('unsupported-ack', bot.id, '已让信息搜集专查周末场次。', 76000)
  const records = new VoiceRecords(dir, store)
  t.after(() => { records.flushAll(); store.flushAll(); rmSync(dir, { recursive: true, force: true }) })
  const record = records.create(randomUUID(), chat.id, bot.id)
  const ask = (user: string) => {
    const round: VoiceRound = { id: randomUUID(), user, at: record.startedAt + record.rounds.length + 1, played: [], receipts: [] }
    record.rounds.push(round)
    records.save(record)
    return round
  }
  const orchestrator = new Orchestrator(() => team, store, new Approvals(),
    new Memory(dir), () => false)
  const run = (round: VoiceRound) => orchestrator.runVoice(chat.id, bot, round, records.context(chat, record, round), new AbortController().signal)
  assert.equal(await run(ask('星光剧场座位查完了吗？')), '剧场座位表已整理完毕。')
  assert.equal(await run(ask('刚才那个项目查完了吗？')), '上一份报告已回传，追加查询没找到接单回执。')
  add('user-linked', 'user', '查一下周末场次', 90000)
  add('relay-linked', bot.id, '', 91000, { botRelay: { fromBotId: bot.id, sourceMessageId: 'user-linked',
    targets: [{ botId: 'researcher', threadId: thread.id, requestId: 'worker-request' }] } })
  store.addMessage(thread.id, { id: 'worker-request', authorId: bot.id, text: '查周末场次', createdAt: at + 91001,
    conversationId: thread.id, status: 'done' })
  store.addMessage(thread.id, { id: 'worker-result', authorId: 'researcher', text: '本轮零新增一手证据。', createdAt: at + 99000,
    conversationId: thread.id, status: 'done', handoffSourceId: 'worker-request' })
  assert.equal(await run(ask('周末场次查完了吗？')), '后台已回报，这轮没有拿到新的一手证据。')
})

test('One browser may resume its call while a second window is rejected; an empty call leaves no marker', { timeout: 9000 }, async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'grok-voice-reconnect-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const team = defaultTeam(dir)
  const bot = team.agents[0]!
  const store = new Store(dir)
  store.seed(team)
  const conversationId = 'dm-' + bot.id
  const records = new VoiceRecords(dir, store)
  const calls = new VoiceCalls(store, records, () => team.agents, () => 'unused-key', async () => '')
  const server = createServer()
  attachVoiceSocket(server, () => true, (ws) => calls.connect(ws))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const host = '127.0.0.1:' + address.port
  const open = async (id: string, type: string) => {
    const ws = new WebSocket('ws://' + host + VOICE_PATH, { origin: 'http://' + host })
    t.after(() => ws.terminate())
    await once(ws, 'open')
    ws.send(JSON.stringify({ type, callId: id, conversationId, botId: bot.id }))
    const [data] = await once(ws, 'message')
    return { ws, reply: JSON.parse(data.toString()) }
  }
  const id = randomUUID()
  const first = await open(id, 'start')
  assert.equal(first.reply.type, 'ready')
  const second = await open(randomUUID(), 'start')
  assert.equal(second.reply.type, 'error')
  first.ws.terminate()
  await once(first.ws, 'close')
  const resumed = await open(id, 'resume')
  assert.equal(resumed.reply.callId, id)
  assert.equal(resumed.reply.type, 'ready')
  resumed.ws.send(JSON.stringify({ type: 'hangup', callId: id, seq: 1 }))
  await once(resumed.ws, 'close')
  assert.equal(store.get(conversationId)?.messages.length, 0)
  assert.equal(records.read(id), undefined)
})

test('Idle announcements use the voice WebSocket and yield to playback and recording', { timeout: 4000 }, async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'grok-voice-announcement-'))
  const team = defaultTeam(dir)
  const bot = team.agents[0]!
  const store = new Store(dir)
  store.seed(team)
  const id = 'dm-' + bot.id
  const records = new VoiceRecords(dir, store)
  const spoken: string[] = []
  const calls = new VoiceCalls(store, records, () => team.agents, () => 'test-key', async () => '', undefined,
    async (_key, _voice, text, _signal, onAudio) => { spoken.push(text); onAudio(Buffer.alloc(240)) })
  const server = createServer()
  attachVoiceSocket(server, () => true, (socket) => calls.connect(socket))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const host = '127.0.0.1:' + address.port
  const callId = randomUUID()
  const client = new WebSocket('ws://' + host + VOICE_PATH, { origin: 'http://' + host })
  t.after(() => { calls.end(id); client.terminate(); server.close(); records.flushAll(); rmSync(dir, { recursive: true, force: true }) })
  const inbox: { type: string; turnId?: string; generation?: number }[] = []
  let frames = 0
  client.on('message', (message, binary) => {
    if (binary) frames++
    else inbox.push(JSON.parse(message.toString()))
  })
  const until = async (predicate: () => boolean) => {
    for (let attempt = 0; attempt < 300 && !predicate(); attempt++) await delay(5)
    assert.ok(predicate())
  }
  await once(client, 'open')
  client.send(JSON.stringify({ type: 'start', callId, conversationId: id, botId: bot.id }))
  await until(() => inbox.some((event) => event.type === 'ready'))
  assert.equal(calls.activeRecordByConversation(id)?.id, callId)
  assert.equal(calls.announceWhenIdle(id, 'Go 档为 49 元每月，详情在聊天。'), true)
  await until(() => inbox.some((event) => event.type === 'reply-end'))
  assert.deepEqual(spoken, ['Go 档为 49 元每月，详情在聊天。'])
  assert.equal(frames, 1)
  assert.equal(calls.announceWhenIdle(id, '此时正在播放。'), false)
  const first = inbox.find((event) => event.type === 'reply-end')!
  client.send(JSON.stringify({ type: 'played', callId, seq: 1, turnId: first.turnId, generation: first.generation, index: 0, ms: 5, complete: true }))
  await until(() => calls.announceWhenIdle(id, '播放完可以播报下一次。') || spoken.length === 2)
  await until(() => inbox.filter((event) => event.type === 'reply-end').length === 2)
  const second = inbox.filter((event) => event.type === 'reply-end').at(-1)!
  const speechId = randomUUID()
  client.send(JSON.stringify({ type: 'speech-start', callId, seq: 2, turnId: speechId }))
  client.send(JSON.stringify({ type: 'played', callId, seq: 3, turnId: second.turnId, generation: second.generation, index: 0, ms: 5, complete: true }))
  await delay(20)
  assert.equal(calls.announceWhenIdle(id, '此时正在录音。'), false)
  client.send(JSON.stringify({ type: 'speech-end', callId, seq: 4, turnId: speechId, voicedMs: 0 }))
  await until(() => inbox.some((event) => event.type === 'endpoint' && event.turnId === speechId))
  assert.equal(calls.announceWhenIdle(id, '现在已经空闲。'), true)
  assert.equal(records.read(callId)?.rounds.length, 0)
})
