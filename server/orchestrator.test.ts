import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import { DEEPSEEK_MODEL, DEEPSEEK_PROVIDER } from '../shared/catalog.js'
import { buildDmTurnMessages, buildTurnPrompt } from './prompt.js'
import { findMentions } from './mentions.js'
import { expandSkills, initialQueue, Orchestrator } from './orchestrator.js'
import { nextRun, parseCron } from './cron.js'
import { Approvals, reviewByRules } from './approvals.js'
import { subscribe } from './events.js'
import { Memory } from './memory.js'
import { __test as routerTest } from './router.js'
import { Store } from './store.js'
import { createPresetAgent, defaultTeam, loadTeam } from './team.js'
import type { Agent, Conversation, Message, RenderTask, ServerEvent, Team } from '../shared/types.js'
import { voiceProgressQuestion } from './voice-language.js'

function agent(id: string, name: string): Agent {
  return { id, name, role: 'ROLE', color: '#fff', model: DEEPSEEK_MODEL, effort: 'low', personality: 'p', tools: [], permissionMode: 'dontAsk', shape: 'blob', mcpServers: [], autoApproveTools: false, provider: 'deepseek', muted: false, approvals: 'auto' }
}

const khaled = agent('khaled', 'KHALED')
const omar = agent('omar', 'OMAR')
const sara = agent('sara', 'SARA ALI')
const team: Team = { company: 'Co', owner: { id: 'user', name: 'Mahmoud Amr', title: 'CEO' }, workspace: '.', agents: [khaled, omar, sara], mcpServers: {}, providers: { deepseek: DEEPSEEK_PROVIDER }, settings: { maxMessagesPerRound: 8, maxTurnsPerAgentPerRound: 2, maxTurnsPerReply: 40, groupMode: 'everyone', language: 'auto', notifications: true, autoReview: [] }, skills: { standup: { name: 'Standup', description: '', body: 'List what shipped, what is blocked, what is next.' } } }
const smartTeam: Team = { ...team, settings: { ...team.settings, groupMode: 'smart' } }

function group(memberIds = ['user', 'khaled', 'omar', 'sara']): Conversation {
  return { id: 'group', kind: 'group', name: 'Team', memberIds, messages: [], sessions: {} }
}

test('findMentions is case-insensitive, ordered by appearance, and respects word boundaries', () => {
  const found = findMentions('hey @omar and @Khaled, not @omarx or @sara', team.agents)
  assert.deepEqual(found.map((a) => a.id), ['omar', 'khaled'])
})

test('findMentions matches multi-word names and excludes self', () => {
  const found = findMentions('@SARA ALI can you check? @omar too', team.agents, 'omar')
  assert.deepEqual(found.map((a) => a.id), ['sara'])
})

test('initialQueue: no mentions means everyone in team order (everyone mode)', () => {
  assert.deepEqual(initialQueue(team, group(), 'hello all')?.map((a) => a.id), ['khaled', 'omar', 'sara'])
})

test('initialQueue: smart mode defers to the router unless someone is mentioned', () => {
  assert.equal(initialQueue(smartTeam, group(), 'hello all'), null)
  assert.deepEqual(initialQueue(smartTeam, group(), '@omar go')?.map((a) => a.id), ['omar'])
})

test('router.parse accepts ids or names, caps at three, defaults mode to discuss', () => {
  const r = routerTest.parse('Sure: {"speakers":["OMAR","khaled","sara","nobody","omar"],"mode":"weird"}', team.agents)
  assert.deepEqual(r?.ids, ['omar', 'khaled', 'sara'])
  assert.equal(r?.mode, 'discuss')
  assert.equal(routerTest.parse('no json here', team.agents), null)
})

test('initialQueue: mentions restrict to the mentioned members', () => {
  assert.deepEqual(initialQueue(team, group(), '@omar fix the bug')?.map((a) => a.id), ['omar'])
})

test('initialQueue: a DM always goes to the one member', () => {
  const dm: Conversation = { id: 'dm-omar', kind: 'dm', name: 'OMAR', memberIds: ['user', 'omar'], messages: [], sessions: {} }
  assert.deepEqual(initialQueue(team, dm, '@khaled?')?.map((a) => a.id), ['omar'])
})

test('buildTurnPrompt stays within the configured history window and honors Bot and conversation clears', () => {
  const c = group()
  c.messages = [
    { id: '1', conversationId: 'group', authorId: 'user', text: 'first', createdAt: 1, status: 'done' },
    { id: '2', conversationId: 'group', authorId: 'omar', text: 'my reply', createdAt: 2, status: 'done' },
    { id: '3', conversationId: 'group', authorId: 'khaled', text: 'later', createdAt: 3, status: 'done' },
  ]
  const capped = { ...team, settings: { ...team.settings, contextWindowMessages: 2 } }
  const window = buildTurnPrompt(capped, c, omar, false)
  assert.ok(window.includes('[KHALED]: later'))
  assert.ok(!window.includes('first'))
  const fresh = buildTurnPrompt(team, c, omar, false)
  assert.ok(fresh.includes('[Mahmoud Amr]: first'))
  assert.ok(fresh.includes('[OMAR (you)]: my reply'), 'stateless providers see their own earlier lines marked (you)')
  c.botContextClearedAt = { omar: 2 }
  assert.doesNotMatch(buildTurnPrompt(team, c, omar, false), /first|my reply/)
  assert.match(buildTurnPrompt(team, c, khaled, false), /first/)
  c.contextClearedAt = 3
  assert.doesNotMatch(buildTurnPrompt(team, c, khaled, false), /first|my reply|later/)
})

test('@everyone mentions every member except the speaker', () => {
  assert.deepEqual(findMentions('@everyone status?', team.agents, 'omar').map((a) => a.id), ['khaled', 'sara'])
})

test('中文 @提及 按顺序触发，@全员 只包含当前群成员并排除发言人', () => {
  const zongmi = agent('zongmi', '总秘')
  const animation = agent('animation', '动画制作')
  const writer = agent('copywriter', '文案脚本')
  const short = agent('anim', '动画')
  const agents = [zongmi, animation, writer, short]
  assert.deepEqual(findMentions('请@动画制作，@总秘：@文案脚本 @总秘', agents), [animation, zongmi, writer])
  assert.deepEqual(findMentions('@动画制作师、@全员参与、mail@总秘', agents), [])
  assert.deepEqual(findMentions('@全员：同步进度', agents, 'zongmi'), [animation, writer, short])
  const chineseTeam = { ...smartTeam, agents }
  const video = group(['user', 'zongmi', 'animation', 'copywriter'])
  assert.deepEqual(initialQueue(chineseTeam, video, '@全员 同步进度'), [zongmi, animation, writer])
  assert.deepEqual(initialQueue(chineseTeam, video, '@动画制作，开始生图'), [animation])
  assert.deepEqual(routerTest.parse('{"speakers":["总秘","动画制作","文案脚本"],"mode":"build"}', agents)?.ids, ['zongmi', 'animation', 'copywriter'])
})

test('极简冷启动仅留 1 个主 Bot，并支持群聊思考引用持久化与零工具写作搭子隔离', { timeout: 5_000 }, async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'grokbot-phase1-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const chineseTeam = loadTeam(path.resolve('team.example.json'))
  chineseTeam.providers.deepseek = { kind: 'openai', label: 'mock', baseUrl: 'http://relay.test', models: ['deepseek-flash'] }
  assert.equal(chineseTeam.agents.length, 1)
  assert.equal(chineseTeam.agents[0]?.id, 'zongmi')
  assert.equal(chineseTeam.agents[0]?.isPrimary, true)
  assert.equal(chineseTeam.agents[0]?.model, 'deepseek-flash')
  const store = new Store(dir)
  store.seed(chineseTeam, true)
  assert.equal(store.list().length, 1)
  assert.ok(store.get('dm-zongmi'))

  const animationAgent = {
    ...chineseTeam.agents[0]!,
    id: 'animation',
    name: '动画制作',
    role: '动画制作',
    isPrimary: false,
    pinned: false,
    webSearch: false,
    thinking: true,
    tools: ['MiniMaxDirector'],
  }
  const writerAgent = {
    ...chineseTeam.agents[0]!,
    id: 'writer',
    name: '写作搭子',
    role: '写作搭子',
    isPrimary: false,
    pinned: false,
    webSearch: false,
    thinking: false,
    autonomousMode: false,
    maxSkillsPerTurn: 0,
    tools: [],
    mcpServers: [],
  }
  chineseTeam.agents.push(animationAgent, writerAgent)
  store.seed(chineseTeam)
  const videoGroup = store.createGroup('视频制作项目群', ['user', 'zongmi', 'animation'])
  const writerDm = store.get('dm-writer')!

  const memory = new Memory(dir)
  const orchestrator = new Orchestrator(() => chineseTeam, store, new Approvals(), memory, () => false)
  const requests: Record<string, unknown>[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)))
    return Response.json({ choices: [{ message: { content: '准备好了。', reasoning_content: '先检查素材。', annotations: [{ type: 'url_citation', url_citation: { title: '文档', url: 'https://example.com/guide' } }] } }] })
  })
  const events: ServerEvent[] = []
  const done = new Promise<Message>((resolve) => {
    t.after(subscribe((event) => {
      events.push(event)
      if (event.type === 'message:done' && event.message.authorId === 'animation') resolve(event.message)
    }))
  })
  orchestrator.post(videoGroup.id, '@动画制作，检查素材', { webSearch: false, thinking: true })
  const reply = await done
  assert.equal(reply.reasoning, '先检查素材。')
  assert.equal(reply.citations?.[0]?.title, '文档')
  assert.ok(events.some((event) => event.type === 'message:reasoning' && event.delta === '先检查素材。'))
  assert.deepEqual(requests[0]?.thinking, { type: 'enabled' })
  assert.ok((requests[0]?.tools as { type: string }[]).every(({ type }) => type === 'function'))

  store.update(videoGroup.id, { name: '我的制作群' })
  const restarted = new Store(dir)
  restarted.seed(chineseTeam)
  assert.equal(restarted.get(videoGroup.id)?.name, '我的制作群')
  assert.deepEqual(restarted.get(videoGroup.id)?.messages.at(-1), reply)

  const writer = chineseTeam.agents.find((person) => person.id === 'writer')
  assert.ok(writer && writer.tools.length === 0 && writer.mcpServers.length === 0 && !writer.webSearch && !writer.thinking)
  const sendToWriter = (text: string) => new Promise<void>((resolve) => {
    const unsubscribe = subscribe((event) => {
      if (event.type !== 'message:done' || event.message.authorId !== 'writer') return
      unsubscribe()
      resolve()
    })
    orchestrator.post(writerDm.id, text, { webSearch: true, thinking: true })
  })
  const command = '/分镜脚本 /账单预算 为一只散步的小猫写脚本'
  await sendToWriter(command)
  const skillRequest = requests.at(-1)
  const body = chineseTeam.skills.storyboard?.body
  assert.ok(!body || !JSON.stringify(skillRequest?.messages).includes(body))
  assert.ok(!JSON.stringify(skillRequest?.messages).includes(chineseTeam.skills['budget-check']?.body ?? 'unavailable'))
  const sharedTools = skillRequest?.tools as { function?: { name: string } }[] | undefined
  assert.ok(sharedTools?.some((tool) => tool.function?.name === 'ListBots'))
  assert.ok(sharedTools?.some((tool) => tool.function?.name === 'read_file'))
  assert.ok(!sharedTools?.some((tool) => tool.function?.name === 'LoadSkill'))
  assert.deepEqual(skillRequest?.thinking, { type: 'enabled' })
  assert.equal(store.get('dm-writer')?.messages[0]?.text, command)
  await sendToWriter('在吗')
  assert.deepEqual(requests.at(-1)?.thinking, { type: 'disabled' })
  if (body) assert.ok(!JSON.stringify(requests.at(-1)?.messages).includes(body))
})

test('expandSkills replaces /skill tokens and leaves unknown ones', () => {
  assert.equal(expandSkills(team, '/standup please'), '[Skill "Standup": List what shipped, what is blocked, what is next.] please')
  assert.equal(expandSkills(team, 'see /unknown and a/b'), 'see /unknown and a/b')
  assert.equal(expandSkills(team, '路径 /standup/readme.md'), '路径 /standup/readme.md')
  assert.equal(expandSkills(team, '示例：`/standup`'), '示例：`/standup`')
})

test('cron: parse, next run, and bad input', () => {
  const n = nextRun('0 8 * * *', new Date(2026, 8, 13, 9, 0))
  assert.ok(n && n.getHours() === 8 && n.getDate() === 14)
  const w = nextRun('0 9 * * 0-4', new Date(2026, 8, 11, 12, 0)) // Friday → Sunday 09:00
  assert.ok(w && w.getDay() === 0 && w.getHours() === 9)
  assert.throws(() => parseCron('99 * * * *'))
  assert.throws(() => parseCron('* * *'))
})

test('auto-review: require beats allow, no rule asks', () => {
  const t2: Team = { ...team, settings: { ...team.settings, autoReview: [{ id: '1', action: 'allow', tool: 'Bash' }, { id: '2', action: 'require', tool: 'Bash', match: 'rm -rf' }] } }
  assert.equal(reviewByRules(t2, 'Bash', { command: 'git status' }), 'allow')
  assert.equal(reviewByRules(t2, 'Bash', { command: 'rm -rf dist' }), 'require')
  assert.equal(reviewByRules(t2, 'Write', { file_path: 'x' }), 'ask')
})


test('An already aborted approval returns false and never emits a request', async () => {
  const approvals = new Approvals()
  const events: ServerEvent[] = []
  const unsubscribe = subscribe((event) => events.push(event))
  try {
    assert.equal(await approvals.ask('dm-zongmi', 'zongmi', 'Bash', {}, AbortSignal.abort()), false)
    assert.deepEqual(approvals.list(), [])
    assert.deepEqual(events, [])
  } finally {
    unsubscribe()
  }
})

function parallelChat(t: TestContext,
  quick: (input: { userMessage: string; liveTaskStatus: { work: { taskExcerpt: string; recentActivity: string[] } } }) => string | Promise<string>,
  littleDevil = false, quickAckDelayMs?: number) {
  const dir = mkdtempSync(path.join(tmpdir(), 'grokbot-parallel-chat-'))
  const base = defaultTeam(dir)
  const { next: team, agent } = littleDevil ? createPresetAgent(base, { name: '小恶魔' }) : { next: base, agent: base.agents[0]! }
  team.providers.deepseek = { kind: 'openai', label: 'mock', baseUrl: 'http://relay.test' }
  const store = new Store(dir)
  store.seed(team)
  const dm = `dm-${agent.id}`
  const memory = new Memory(dir)
  memory.ensure(agent.id)
  memory.write(agent.id, '台前也记得：收藏标签叫海风。')
  const orchestrator = new Orchestrator(() => team, store, new Approvals(), memory, () => false, { quickAckDelayMs })
  const events: ServerEvent[] = []
  const unsubscribe = subscribe((event) => { events.push(structuredClone(event)) })
  t.after(() => { unsubscribe(); orchestrator.stop(dm); store.flushAll(); rmSync(dir, { recursive: true, force: true }) })

  let backgroundSignal: AbortSignal | undefined
  let release!: () => void
  const encode = new TextEncoder()
  const completion = (text: string) => Response.json({ choices: [{ message: { content: text }, finish_reason: 'stop' }] })
  let rounds = 0
  let quickCalls = 0
  const prompts: string[] = []
  const quickPrompts: string[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    if (!body.stream) {
      quickCalls++
      quickPrompts.push(body.messages[0].content)
      assert.deepEqual(body.thinking, { type: 'disabled' })
      assert.equal(body.tools, undefined)
      return completion(await quick(JSON.parse(body.messages[1].content)))
    }
    prompts.push(body.messages.filter((message: { role: string }) => message.role === 'user')
      .map((message: { content: unknown }) => typeof message.content === 'string' ? message.content : JSON.stringify(message.content)).join('\n\n'))
    if (++rounds > 1) return completion('新任务已完成。')
    backgroundSignal = init.signal ?? undefined
    return new Response(new ReadableStream({
      start(stream) {
        stream.enqueue(encode.encode('data: ' + JSON.stringify({ choices: [{ delta: {
          server_tool_calls: [{ calls: [{ sources: [{ url: 'https://example.test/evidence' }] }] }],
        } }] }) + '\n\n'))
        const abort = () => stream.error(backgroundSignal?.reason)
        backgroundSignal?.addEventListener('abort', abort, { once: true })
        release = () => {
          backgroundSignal?.removeEventListener('abort', abort)
          stream.enqueue(encode.encode('data: ' + JSON.stringify({ choices: [{ delta: { content: '原任务已完成。' },
            finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n'))
          stream.close()
        }
      },
    }), { headers: { 'content-type': 'text/event-stream' } })
  })
  const waitFor = (predicate: (event: ServerEvent) => boolean) => new Promise<void>((resolve) => {
    if (events.some(predicate)) return resolve()
    const unlisten = subscribe((event) => {
      if (!predicate(event)) return
      unlisten()
      resolve()
    })
    t.after(unlisten)
  })
  const waitText = (text: string) => waitFor((event) => event.type === 'message:done' && event.message.authorId === agent.id && event.message.text === text)
  const task = '请联网查证并整理完整报告。' + '说明。'.repeat(55)
  orchestrator.post(dm, task)
  return {
    post: (text: string) => orchestrator.post(dm, text, { webSearch: true, thinking: true }),
    ready: waitFor((event) => event.type === 'message:activity' && event.line === '正在联网核查来源'),
    waitText, waitIdle: () => waitFor((event) => event.type === 'round' && !event.running),
    background: () => backgroundSignal, busy: () => orchestrator.isBusy(dm),
    counts: () => ({ rounds, quickCalls }), finish: () => release(), events, task, prompts, quickPrompts,
    messages: () => store.get(dm)!.messages,
    log: () => memory.vault(agent.id).logs.map((date) => memory.readLog(agent.id, date)).join('\n'),
  }
}

test('DM progress and chat use the live snapshot and never abort the active request', { timeout: 3000 }, async (t) => {
  const inputs: string[] = []
  const chat = parallelChat(t, (input) => {
    inputs.push(input.userMessage)
    if (input.userMessage === '查到哪一步了？') {
      assert.equal(input.liveTaskStatus.work.taskExcerpt, chat.task.slice(0, 160))
      assert.deepEqual(input.liveTaskStatus.work.recentActivity, ['正在联网核查来源'])
      return JSON.stringify({ reply: '我正在联网核查来源。', queueTask: false })
    }
    return '我在，猫也在。'
  })
  await chat.ready
  chat.post('查到哪一步了？')
  chat.post('我旁边的猫打了个哈欠。')
  await chat.waitText('我正在联网核查来源。')
  await chat.waitText('我在，猫也在。')
  assert.deepEqual(inputs, ['查到哪一步了？', '我旁边的猫打了个哈欠。'])
  assert.equal(chat.background()?.aborted, false)
  assert.equal(chat.busy(), true)
  assert.deepEqual(chat.counts(), { rounds: 1, quickCalls: 2 })
  assert.match(chat.quickPrompts[1] ?? '', /像微信里熟人聊天.*自然接梗，别用客服套话/u)
  assert.match(chat.quickPrompts[1] ?? '', /长期记忆\n台前也记得：收藏标签叫海风/u)
  assert.doesNotMatch(chat.log(), /我在，猫也在/u)
  assert.doesNotMatch(chat.quickPrompts[1] ?? '', /重度毒舌乐子人/u)
  chat.finish()
  await chat.waitText('原任务已完成。')
  assert.match(chat.log(), /原任务已完成/u)
})

test('A delayed DM reply follows both the interjection and its foreground reply', { timeout: 3000 }, async (t) => {
  const interjectionText = '我旁边的猫打了个哈欠。'
  const foregroundText = '我在，猫也在。'
  const chat = parallelChat(t, ({ userMessage }) => {
    assert.equal(userMessage, interjectionText)
    return foregroundText
  })
  await chat.ready
  const placeholder = chat.events.find((event) => event.type === 'message:start')
  assert.ok(placeholder?.type === 'message:start' && !placeholder.message.text)
  chat.post(interjectionText)
  await chat.waitText(foregroundText)
  chat.finish()
  await chat.waitIdle()
  const messages = chat.messages()
  const reply = messages.at(-1)!
  assert.equal(reply.id, placeholder.message.id)
  assert.equal(reply.text, '原任务已完成。')
  for (const text of [interjectionText, foregroundText]) {
    const earlier = messages.find((message) => message.text === text)
    assert.ok(earlier, text)
    assert.ok(messages.indexOf(earlier) < messages.indexOf(reply))
    assert.ok(reply.seq! > earlier.seq!)
    assert.ok(reply.createdAt >= earlier.createdAt)
  }
  assert.equal(reply.inReplyTo, messages[0]?.id)
})

test('A DM with only an async render inspects the canvas and saves its intermediate image on the Bot reply', { timeout: 3000 }, async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'grokbot-async-render-'))
  const team = defaultTeam(dir)
  const agent = team.agents[0]!
  team.providers.deepseek = { kind: 'openai', label: 'mock', baseUrl: 'http://relay.test' }
  const store = new Store(dir)
  store.seed(team)
  const conversationId = `dm-${agent.id}`
  team.settings.minimaxGatewayUrl = 'http://studio.test'
  const renderAbort = new AbortController()
  const orchestrator = new Orchestrator(() => team, store, new Approvals(), new Memory(dir), () => false, {
    director: () => { throw new Error('existing render must not be resubmitted') },
    stopRenders: () => renderAbort.abort(),
  })
  t.after(() => { orchestrator.stop(conversationId); store.flushAll(); rmSync(dir, { recursive: true, force: true }) })
  const createdAt = store.nextMessageAt(conversationId)
  const detail = '图片 1/1 已完成 · 视频 V02 采样中 62% (5/8)'
  const task: RenderTask = { id: 'render', messageId: 'card', conversationId, agentId: agent.id, canvasId: 'harbor',
    kind: 'video', aspectRatio: '16:9', prompt: '港口短片', stage: 'generating_480p', stageLabel: 'V02 采样中',
    progress: 62, samplingProgress: 62, detail, startedAt: createdAt, updatedAt: createdAt }
  store.addMessage(conversationId, { id: 'card', conversationId, authorId: agent.id, text: '',
    status: 'streaming', createdAt, renderTasks: [task] })
  const snapshot = orchestrator.liveTaskSnapshot(conversationId, agent.id)
  assert.equal(snapshot.running, false)
  assert.equal(snapshot.renders[0]?.canvasId, 'harbor')
  assert.equal(snapshot.renders[0]?.detail, detail)

  const replies: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    const route = new URL(url).pathname
    replies.push(route)
    if (route === '/api/models') return Response.json({ catalog: [] })
    if (route === '/api/generation-status') return Response.json({ active: [{ job_id: 'v2-job', phase: 'sampling', step: 5, total: 8 }] })
    if (route === '/api/canvases/harbor') return Response.json({ canvas: { nodes: [
      { id: 'i1', refCode: 'I01', type: 'image', status: 'completed', assetId: 'harbor-image' },
      { id: 'v2', refCode: 'V02', type: 'video', status: 'queued', jobId: 'v2-job' },
    ] } })
    if (route === '/api/assets/harbor-image') return Response.json({ asset: { asset_id: 'harbor-image', type: 'image', title: '港口' } })
    assert.equal(route, '/chat/completions')
    const body = JSON.parse(String(init?.body))
    assert.equal(body.stream, true)
    const receipts = body.messages.filter((message: { role: string }) => message.role === 'tool')
    if (!receipts.length) {
      assert.match(body.messages[1].content, /图片 1\/1 已完成.*画布 harbor/u)
      assert.ok(body.tools.some((tool: { function: { name: string } }) => tool.function.name === 'MiniMaxStatus'))
      return Response.json({ choices: [{ message: { tool_calls: [{ id: 'inspect', type: 'function', function: {
        name: 'MiniMaxStatus', arguments: '{}',
      } }] }, finish_reason: 'tool_calls' }] })
    }
    if (receipts.length === 1) {
      const inspection = JSON.parse(receipts[0].content)
      assert.equal(inspection.canvas.nodes[1].progressPercent, 62)
      return Response.json({ choices: [{ message: { tool_calls: [{ id: 'send', type: 'function', function: {
        name: 'MiniMaxAssets', arguments: JSON.stringify({ sendAssetIds: inspection.canvas.completedImageAssetIds }),
      } }] }, finish_reason: 'tool_calls' }] })
    }
    assert.deepEqual(JSON.parse(receipts[1].content), { sent: [{ assetId: 'harbor-image', kind: 'image', title: '港口' }], missing: [] })
    return Response.json({ choices: [{ message: { content: '图片已发。' }, finish_reason: 'stop' }] })
  })

  await new Promise<string>((complete) => {
    orchestrator.post(conversationId, '图片跑完了吗？把图发我看看。', { complete, webSearch: false })
  })
  const messages = store.get(conversationId)?.messages ?? []
  assert.equal(messages.at(-1)?.authorId, agent.id)
  assert.equal(messages.at(-1)?.media?.[0]?.url, '/api/minimax/assets/harbor-image/file')
  assert.equal(messages.find((message) => message.id === 'card')?.status, 'streaming')
  assert.equal(renderAbort.signal.aborted, false)
  assert.equal(replies.filter((route) => route === '/chat/completions').length, 3)
  orchestrator.post(conversationId, '取消')
  assert.equal(renderAbort.signal.aborted, true)
  assert.match(store.get(conversationId)?.messages.at(-1)?.text ?? '', /已停下当前任务/u)
  assert.equal(replies.filter((route) => route === '/chat/completions').length, 3)
})

test('A slow DM displays the formal reply after its one acknowledgement and leaves a fast reply alone', { timeout: 3000 }, async (t) => {
  const chat = parallelChat(t, () => assert.fail('an acknowledgement needs no extra model call'), false, 20)
  await chat.ready
  const ackPattern = /^(?:我去查下资料，马上回你。|稍等，我去核对一下最新消息。|我先去翻下官网，查完发你。)$/u
  const started = Date.now()
  while (!chat.events.some((event) => event.type === 'message:done' && ackPattern.test(event.message.text))) {
    if (Date.now() - started > 2500) assert.fail('timed out waiting for natural slow-DM acknowledgement')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  const placeholder = chat.events.find((event) => event.type === 'message:start')
  const ackIndex = chat.events.findIndex((event) => event.type === 'message:done' && ackPattern.test(event.message.text))
  assert.ok(placeholder?.type === 'message:start')
  assert.equal(placeholder.message.text, '')
  assert.ok(chat.events.indexOf(placeholder) < ackIndex)
  assert.equal(chat.background()?.aborted, false)
  chat.finish()
  await chat.waitIdle()
  const messages = chat.messages()
  const ack = messages.find((message) => ackPattern.test(message.text))
  const reply = messages.at(-1)!
  assert.ok(ack)
  assert.equal(reply.id, placeholder.message.id)
  assert.equal(reply.text, '原任务已完成。')
  assert.ok(messages.indexOf(reply) > messages.indexOf(ack))
  assert.ok(reply.seq! > ack.seq!)
  assert.ok(reply.createdAt >= ack.createdAt)
  const starts = chat.events.filter((event) => event.type === 'message:start').filter((event) => event.message.id === reply.id)
  assert.deepEqual(starts.map((event) => [event.message.seq, event.message.text]), [[placeholder.message.seq, ''], [reply.seq, '']])
  const deltaIndex = chat.events.findIndex((event) => event.type === 'message:delta' && event.messageId === reply.id)
  assert.ok(ackIndex < chat.events.indexOf(starts[1]!) && chat.events.indexOf(starts[1]!) < deltaIndex)
  chat.post('简单问答')
  await chat.waitText('新任务已完成。')
  await new Promise((resolve) => setTimeout(resolve, 40))
  const acknowledgements = chat.events.filter((event) => event.type === 'message:done' && ackPattern.test(event.message.text))
  assert.equal(acknowledgements.length, 1)
  assert.doesNotMatch(acknowledgements[0]!.type === 'message:done' ? acknowledgements[0]!.message.text : '', /我在处理这项任务|随时问我进度/u)
  assert.deepEqual(chat.counts(), { rounds: 2, quickCalls: 0 })
})

test('DM progress reads the exact active handoff request in the worker thread', { timeout: 3000 }, async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'grokbot-handoff-progress-'))
  const { next: team, agent: worker } = createPresetAgent(defaultTeam(dir), { name: '信息搜集' })
  team.providers.deepseek = { kind: 'openai', label: 'mock', baseUrl: 'http://relay.test' }
  const sender = team.agents.find((agent) => agent.isPrimary)!
  const id = 'dm-' + sender.id
  const store = new Store(dir)
  store.seed(team)
  const orchestrator = new Orchestrator(() => team, store, new Approvals(), new Memory(dir), () => false, {})
  const events: ServerEvent[] = []
  const unlisten = subscribe((event) => events.push(event))
  const until = async (predicate: (event: ServerEvent) => boolean) => {
    for (let attempt = 0; attempt < 300 && !events.some(predicate); attempt++) await new Promise((resolve) => setTimeout(resolve, 5))
    assert.ok(events.some(predicate))
  }
  let releaseWorker: (() => void) | undefined
  let workerSignal: AbortSignal | null | undefined
  t.after(() => { unlisten(); orchestrator.stop(id); store.flushAll(); rmSync(dir, { recursive: true, force: true }) })
  const encode = new TextEncoder()
  const done = (text: string) => Response.json({ choices: [{ message: { content: text }, finish_reason: 'stop' }] })
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { stream: boolean; messages: { role: string; content: string }[] }
    const prompt = body.messages[1]?.content ?? ''
    if (!body.stream && prompt.includes('liveTaskStatus')) {
      const { liveTaskStatus } = JSON.parse(prompt) as { liveTaskStatus: ReturnType<Orchestrator['liveTaskSnapshot']> }
      assert.equal(liveTaskStatus.handoffs[0]?.target, worker.name)
      assert.equal(liveTaskStatus.handoffs[0]?.taskExcerpt, '核对矿物资料')
      assert.equal(liveTaskStatus.handoffs[0]?.stage, '处理中')
      assert.ok(liveTaskStatus.handoffs[0]?.recentActivity.includes('搜索「矿物馆官网」'))
      assert.ok(Number.isInteger(liveTaskStatus.handoffs[0]?.elapsedSec))
      return done('{"reply":"信息搜集正在核对矿物馆官网。","queueTask":false}')
    }
    if (!body.stream || body.messages.some((message) => message.role === 'tool')) return done('接单记录已确认。')
    if (prompt.includes('这是团队内部交接')) {
      workerSignal = init.signal
      return new Response(new ReadableStream({ start(stream) {
        stream.enqueue(encode.encode('data: ' + JSON.stringify({ choices: [{ delta: { server_tool_calls: [{ calls: [
          { action: { queries: ['矿物馆官网'] }, sources: [{ url: 'https://museum.example/mineral' }] },
        ] }] } }] }) + '\n\n'))
        releaseWorker = () => {
          stream.enqueue(encode.encode('data: ' + JSON.stringify({ choices: [{ delta: { content: '矿物资料已核对。' }, finish_reason: 'stop' }] }) + '\n\n'))
          stream.close()
        }
      } }), { headers: { 'content-type': 'text/event-stream' } })
    }
    return Response.json({ choices: [{ message: { reasoning_content: '给调研同事', tool_calls: [{ id: 'assign', type: 'function',
      function: { name: 'MessageBot', arguments: JSON.stringify({ targets: [worker.id], message: '核对矿物资料', waitForReply: false }) } }] },
      finish_reason: 'tool_calls' }] })
  })
  orchestrator.post(id, '请交给信息搜集核对矿物资料。')
  await until((event) => event.type === 'message:activity' && event.line === '搜索「矿物馆官网」')
  orchestrator.post(id, '信息搜集查到哪一步了？')
  await until((event) => event.type === 'message:done' && event.message.text === '信息搜集正在核对矿物馆官网。')
  assert.equal(workerSignal?.aborted, false)
  releaseWorker?.()
  await until((event) => event.type === 'message:done' && event.message.id.startsWith('handoff-reply-'))
  assert.equal(orchestrator.liveTaskSnapshot(id, sender.id).recentCompleted[0]?.workerName, worker.name)
})

test('小恶魔后台干活时，台前收到表情也延续毒舌口吻', { timeout: 3000 }, async (t) => {
  const chat = parallelChat(t, ({ userMessage }) => {
    assert.equal(userMessage, '😈')
    return JSON.stringify({ reply: '这表情一出，准没憋好事。', queueTask: false })
  }, true)
  await chat.ready
  chat.post('😈')
  await chat.waitText('这表情一出，准没憋好事。')
  assert.match(chat.quickPrompts[0] ?? '', /像微信里熟人聊天.*自然接梗，别用客服套话.*重度毒舌乐子人/u)
  assert.equal(chat.background()?.aborted, false)
  chat.finish()
  await chat.waitText('原任务已完成。')
  assert.deepEqual(chat.counts(), { rounds: 1, quickCalls: 1 })
})

test('A quick acknowledgement queues a new independent task behind the original DM round', { timeout: 3000 }, async (t) => {
  const task = '顺便帮我整理另一份销售表。'
  const ack = '收到，手头这个跑完马上接上。'
  const chat = parallelChat(t, (input) => {
    assert.equal(input.userMessage, task)
    return '```json\n' + JSON.stringify({ reply: ack, queueTask: true }) + '\n```'
  })
  await chat.ready
  chat.post(task)
  await chat.waitText(ack)
  assert.deepEqual(chat.counts(), { rounds: 1, quickCalls: 1 })
  assert.equal(chat.background()?.aborted, false)
  chat.finish()
  await chat.waitText('新任务已完成。')
  assert.match(chat.prompts[1] ?? '', /顺便帮我整理另一份销售表。$/u)
  assert.deepEqual(chat.events.flatMap((event) => event.type === 'message:done' && event.message.authorId === 'zongmi'
    ? [event.message.text] : []), [ack, '原任务已完成。', '新任务已完成。'])
})

test('An explicit quick queue decision keeps a progress-shaped request for actual workbench output', { timeout: 3000 }, async (t) => {
  const followUp = '图片跑完了吗？把完成的图发我看看。'
  const ack = '手头这项结束后，我去工作台核实并发图。'
  assert.equal(voiceProgressQuestion(followUp), true)
  const chat = parallelChat(t, ({ userMessage }) => {
    assert.equal(userMessage, followUp)
    return JSON.stringify({ reply: ack, queueTask: true })
  })
  await chat.ready
  chat.post(followUp)
  await chat.waitText(ack)
  assert.match(chat.quickPrompts[0] ?? '', /拉取素材或用工具核实实际产出/u)
  assert.deepEqual(chat.counts(), { rounds: 1, quickCalls: 1 })
  assert.equal(chat.background()?.aborted, false)
  chat.finish()
  await chat.waitText('新任务已完成。')
  assert.match(chat.prompts[1] ?? '', /把完成的图发我看看/u)
  assert.deepEqual(chat.counts(), { rounds: 2, quickCalls: 1 })
})

test('A bare stop command aborts the active DM task immediately and starts no new model call', { timeout: 3000 }, async (t) => {
  const chat = parallelChat(t, () => { throw new Error('stop must be local') })
  await chat.ready
  chat.post('取消')
  assert.equal(chat.background()?.aborted, true)
  await chat.waitText('已停下当前任务。')
  await chat.waitIdle()
  assert.deepEqual(chat.counts(), { rounds: 1, quickCalls: 0 })
})


test('An accepted quick task starts even if the original round finishes before classification', { timeout: 3000 }, async (t) => {
  let classify!: (text: string) => void
  let started!: () => void
  const request = new Promise<void>((resolve) => { started = resolve })
  const verdict = new Promise<string>((resolve) => { classify = resolve })
  const chat = parallelChat(t, () => { started(); return verdict })
  await chat.ready
  chat.post('顺便帮我另查一份报告。')
  await request
  chat.finish()
  await chat.waitIdle()
  assert.deepEqual(chat.counts(), { rounds: 1, quickCalls: 1 })
  classify(JSON.stringify({ reply: '收到，这就接着查。', queueTask: true }))
  await chat.waitText('新任务已完成。')
  assert.deepEqual(chat.counts(), { rounds: 2, quickCalls: 1 })
})

test('A redirect aborts the current model call and runs the replacement task immediately', { timeout: 3000 }, async (t) => {
  const chat = parallelChat(t, () => { throw new Error('redirect must skip the quick model') })
  await chat.ready
  chat.post('算了，改成查 B')
  assert.equal(chat.background()?.aborted, true)
  await chat.waitText('新任务已完成。')
  assert.deepEqual(chat.counts(), { rounds: 2, quickCalls: 0 })
  assert.match(chat.prompts[1] ?? '', /算了，改成查 B.*优先处理用户最新的改向指令/su)
})

test('Store and Orchestrator enforce strictly monotonic timestamps under concurrent interrupts', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'grokbot-monotonic-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const cfg = defaultTeam(dir)
  cfg.providers.deepseek = { kind: 'openai', label: 'relay', baseUrl: 'http://relay.test' }
  const store = new Store(dir)
  store.seed(cfg)
  const dm = 'dm-' + cfg.agents[0]!.id
  const orchestrator = new Orchestrator(() => cfg, store, new Approvals(), new Memory(dir), () => false)
  t.after(() => { orchestrator.stop(dm); store.flushAll() })
  let releaseMain!: () => void
  const mainStarted = new Promise<void>((resolve) => {
    t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { stream?: boolean }
      if (!body.stream) return Response.json({ choices: [{ message: { content: '{"reply":"秒回收到","queueTask":false}' } }] })
      resolve()
      return new Promise<Response>((done) => {
        releaseMain = () => done(Response.json({ choices: [{ message: { content: '慢任务结果' }, finish_reason: 'stop' }] }))
      })
    })
  })
  orchestrator.post(dm, '问 A', { webSearch: false, thinking: false })
  await mainStarted
  orchestrator.post(dm, '插话 B', { webSearch: false, thinking: false })
  await new Promise((r) => setTimeout(r, 25))
  releaseMain()
  await new Promise<void>((resolve) => {
    const unlisten = subscribe((ev) => {
      if (ev.type === 'round' && ev.conversationId === dm && !ev.running) { unlisten(); resolve() }
    })
  })
  const msgs = store.get(dm)!.messages
  assert.equal(msgs.length, 4)
  for (let i = 1; i < msgs.length; i++) {
    assert.ok((msgs[i - 1]!.seq ?? 0) < (msgs[i]!.seq ?? 0), `seq index ${i}`)
    assert.ok(msgs[i - 1]!.createdAt <= msgs[i]!.createdAt, `createdAt index ${i}`)
  }
  assert.equal(msgs[2]?.ephemeral, true)
  assert.equal(msgs[3]?.text, '慢任务结果')
})

test('DM multi-turn keeps chronological order, skips ephemeral quick replies and anchors delayed replies', () => {
  const dmAgent = agent('helper', '调研')
  const dmTeam: Team = { ...team, agents: [dmAgent] }
  const dm: Conversation = {
    id: 'dm-helper', kind: 'dm', name: '调研', memberIds: ['user', 'helper'], sessions: {},
    messages: [
      { id: 'u1', conversationId: 'dm-helper', authorId: 'user', text: 'pro 订阅 5 小时额度能支撑几轮', createdAt: 10, status: 'done' },
      { id: 'u2', conversationId: 'dm-helper', authorId: 'user', text: '顺便看下今天天气', createdAt: 20, status: 'done' },
      { id: 'q2', conversationId: 'dm-helper', authorId: 'helper', text: '收到，手头查完再看天气。', createdAt: 30, status: 'done', ephemeral: true, inReplyTo: 'u2' },
      { id: 'a1', conversationId: 'dm-helper', authorId: 'helper', text: '官方未按轮次固定，受上下文长度影响。', createdAt: 40, status: 'done', inReplyTo: 'u1' },
    ],
  }
  const turns = buildDmTurnMessages(dmTeam, dm, dmAgent)
  assert.equal(turns.length, 3)
  assert.equal(turns[0]?.role, 'user')
  assert.match(turns[0]!.text, /pro 订阅[\s\S]*顺便看下今天天气/)
  assert.doesNotMatch(turns.map((t) => t.text).join('\n'), /手头查完再看天气/)
  assert.equal(turns[1]?.role, 'assistant')
  assert.match(turns[1]!.text, /^\[回应稍早提问：“pro 订阅 5 小时额度能支撑几轮”\]\n官方未按轮次固定/u)
  assert.equal(turns[2]?.role, 'user')
  const queued = buildDmTurnMessages(dmTeam, dm, dmAgent, undefined, 'u2')
  assert.match(queued.at(-1)!.text, /顺便看下今天天气$/u)
  assert.deepEqual(queued.at(-1)!.sourceMessages.map((message) => message.id), ['u2'])
  assert.equal(queued.filter((turn) => turn.text.includes('顺便看下今天天气')).length, 1)
  assert.deepEqual(dm.messages.map((message) => message.id), ['u1', 'u2', 'q2', 'a1'])
})

test('Queued DM work survives a short sliding window but never crosses a cleared context', () => {
  const bot = agent('secretary', '总秘')
  const office: Team = { ...team, agents: [bot], settings: { ...team.settings, contextWindowMessages: 1 } }
  const conversation: Conversation = {
    id: 'dm-secretary', kind: 'dm', name: bot.name, memberIds: ['user', bot.id], sessions: {},
    messages: [
      { id: 'queued', conversationId: 'dm-secretary', authorId: 'user', text: '再写一句群邀请', createdAt: 1, status: 'done' },
      { id: 'original', conversationId: 'dm-secretary', authorId: bot.id, text: '海报标题已完成', createdAt: 2, status: 'done' },
    ],
  }
  const run = () => buildDmTurnMessages(office, conversation, bot, undefined, 'queued')
  assert.match(run().at(-1)!.text, /再写一句群邀请$/u)
  conversation.contextClearedAt = 1
  assert.ok(run().every((turn) => !turn.text.includes('再写一句群邀请')))
})

test('buildTurnPrompt and buildDmTurnMessages recover trimmed inReplyToExcerpt while respecting context clear', () => {
  const dmAgent = agent('helper', '调研')
  const dmTeam: Team = { ...team, settings: { ...team.settings, contextWindowMessages: 2 }, agents: [dmAgent] }
  const dm: Conversation = {
    id: 'dm-helper', kind: 'dm', name: '调研', memberIds: ['user', 'helper'], sessions: {},
    messages: [
      { id: 'u1', conversationId: 'dm-helper', authorId: 'user', text: '被裁剪出去的原问题 A', createdAt: 10, seq: 1, status: 'done' },
      { id: 'u2', conversationId: 'dm-helper', authorId: 'user', text: '中间消息 B', createdAt: 20, seq: 2, status: 'done' },
      { id: 'a1', conversationId: 'dm-helper', authorId: 'helper', text: '迟到的回答 A', createdAt: 30, seq: 3, status: 'done',
        inReplyTo: 'u1', inReplyToExcerpt: '被裁剪出去的原问题 A' },
    ],
  }
  const turns = buildDmTurnMessages(dmTeam, dm, dmAgent)
  assert.match(turns.map((t) => t.text).join('\n'), /\[回应稍早提问：“被裁剪出去的原问题 A”\]\n迟到的回答 A/u)
  const groupPrompt = buildTurnPrompt(dmTeam, { ...dm, kind: 'group', id: 'g1' }, dmAgent, false)
  assert.match(groupPrompt, /\[回应稍早提问：“被裁剪出去的原问题 A”\]/u)
  dm.contextClearedAt = 25
  const clearedTurns = buildDmTurnMessages(dmTeam, dm, dmAgent)
  assert.doesNotMatch(clearedTurns.map((t) => t.text).join('\n'), /被裁剪出去的原问题 A/)
})
