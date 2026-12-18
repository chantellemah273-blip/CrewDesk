import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { initialState, reducer } from '../client/src/state.js'
import type { Agent, AppState, Attachment, BotVault, Conversation, Message, Routine, ServerEvent } from '../shared/types.js'
import { BotMemory } from './bot-memory.js'
import { summarizeHandoff } from './handoff-summary.js'
import { Routines } from './routines.js'
import { localRoutineDate } from './routine-schedule.js'
import { runLocalTool } from './providers/localtools.js'

test('A handoff without a usable rewrite returns a bounded excerpt and points to the original', async () => {
  const report = '建议采用 B 方案。费用仍待核实。\n' + '不应回传的原始背景'.repeat(200)
  const reply = await summarizeHandoff(undefined, 'unused', { from: '研究员', task: '比较方案', report })
  assert.match(reply, /要点摘录.*交接记录/u)
  assert.match(reply, /建议采用 B 方案。/u)
  assert.match(reply, /费用仍待核实。/u)
  assert.doesNotMatch(reply, /不应回传的原始背景/u)
})

test('A one-off Bot routine runs once and persists the attempt across restart', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'grokbot-routines-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] })
  const calls: string[] = []
  const routines = new Routines(dir, async (routine) => { calls.push(routine.id); return { messageId: 'completed' } })
  const input = { id: 'once', agentId: 'worker', conversationId: 'dm-worker', createdByBotId: 'worker',
    name: '测试提醒', instruction: '发送测试通知', cron: '', runAt: Date.now() + 1000 }
  const created = routines.createFromBot(input)
  assert.equal(routines.createFromBot(input), created)
  routines.start()
  t.mock.timers.tick(20_000)
  await Promise.resolve()
  const restarted = new Routines(dir, async (routine) => { calls.push(routine.id); return {} })
  restarted.start()
  t.mock.timers.tick(20_000)
  assert.deepEqual(calls, ['once'])
  assert.equal(restarted.get('once')?.runs[0]?.messageId, 'completed')
  assert.equal(restarted.get('once')?.nextRunAt, undefined)
  assert.equal(restarted.delete('once'), true)
})

test('BotMemoryRead and BotMemoryWrite support isolated Markdown, project lookup and date log search', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'grokbot-vault-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(path.join(dir, 'memory'))
  writeFileSync(path.join(dir, 'memory', 'alpha.md'), '旧版长期记忆')
  const vault = new BotMemory(dir)
  vault.ensure('alpha')
  vault.ensure('beta')
  const run = (name: string, args: Record<string, unknown>, agentId = 'alpha') => runLocalTool(name, args, dir, false, t.signal, {
    target: { agentId, conversationId: 'dm-alpha' }, settings: {} as never, vault, onMedia: () => {}, onNotice: () => {},
  })
  assert.equal(JSON.parse(await run('BotMemoryRead', { target: 'memory' })).content, '旧版长期记忆')
  await run('BotMemoryWrite', { target: 'memory', content: '偏好中文' })
  await run('BotMemoryWrite', { target: 'project', name: '短片一', content: '### 成品验收' })
  assert.deepEqual(JSON.parse(await run('BotMemoryRead', { target: 'projects' })), ['短片一'])
  assert.equal(JSON.parse(await run('BotMemoryRead', { target: 'project', name: '短片一' })).content, '### 成品验收')
  assert.equal(JSON.parse(await run('BotMemoryRead', { target: 'memory' }, 'beta')).content, '')
  assert.deepEqual(JSON.parse(await run('BotMemoryRead', { target: 'projects' }, 'beta')), [])
  await assert.rejects(run('BotMemoryWrite', { target: 'project', name: '../beta', content: 'bad' }), /名称须为/)
  vault.record('alpha', '测试会话', { id: 'm1', conversationId: 'dm-alpha', authorId: 'alpha', text: '渲染完成\n第二行', createdAt: Date.now(), status: 'done' })
  const [date] = vault.vault('alpha').logs
  assert.ok(date)
  assert.equal(JSON.parse(await run('BotMemoryRead', { target: 'log', date, query: '第二行' })).content, '第二行')
  vault.delete('alpha')
  assert.ok(!existsSync(path.join(dir, 'bots', 'alpha')))
  assert.ok(existsSync(path.join(dir, 'bots', 'beta', 'memory.md')))
})

test('Memory rules prevent accidental wipes, denoise logs, roll canvas index and search across days', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'grokbot-memory-rules-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const vault = new BotMemory(dir)
  vault.ensure('alpha')
  const run = (name: string, args: Record<string, unknown>) => runLocalTool(name, args, dir, false, t.signal, {
    target: { agentId: 'alpha', conversationId: 'dm-alpha' }, settings: {} as never, vault, onMedia: () => {}, onNotice: () => {},
  })
  const initialMemory = '偏好：默认中文简答\n' + '规则：先核对官方来源\n'.repeat(22)
  vault.write('alpha', initialMemory)
  await run('BotMemoryWrite', { target: 'memory', content: '规则：不要编造链接' })
  await run('BotMemoryWrite', { target: 'memory', content: '规则：不要编造链接' })
  const afterAppend = vault.read('alpha')
  assert.equal(afterAppend.split('规则：不要编造链接').length - 1, 1)
  assert.match(afterAppend, /偏好：默认中文简答/)
  await assert.rejects(run('BotMemoryWrite', { target: 'memory', mode: 'replace', content: '太短了' }), /confirmShrink/)
  await assert.rejects(run('BotMemoryWrite', { target: 'memory', mode: 'replace', confirmShrink: 'true', content: '太短了' }), /布尔值/)
  await assert.rejects(run('BotMemoryWrite', { target: 'memory', mode: 'invalid', content: 'x' }), /append 或 replace/)
  await assert.rejects(run('BotMemoryWrite', { target: 'memory', mode: 'replace', confirmShrink: true, content: '超'.repeat(1300) }), /1200/)

  vault.record('alpha', '私聊', { id: 'e1', conversationId: 'dm-alpha', authorId: 'alpha', text: '秒回收到', createdAt: 1, status: 'done', ephemeral: true },
    { id: 'u1', conversationId: 'dm-alpha', authorId: 'user', text: '在跑吗', createdAt: 0, status: 'done' })
  vault.record('alpha', '私聊', { id: 'err1', conversationId: 'dm-alpha', authorId: 'alpha', text: '⚠️ 超时', createdAt: 2, status: 'error' })
  vault.record('alpha', '私聊', { id: 'g1', conversationId: 'dm-alpha', authorId: 'alpha', text: '好的', createdAt: 3, status: 'done' },
    { id: 'u2', conversationId: 'dm-alpha', authorId: 'user', text: '谢谢', createdAt: 2, status: 'done' })
  assert.equal(vault.vault('alpha').logs.length, 0)

  vault.record('alpha', '私聊', {
    id: 'ok1', conversationId: 'dm-alpha', authorId: 'alpha', text: '最终定价为 49 元/月，详见官方说明。',
    createdAt: 4, status: 'done', activity: ['正在联网核查来源', '搜索「噪声过程词」'],
    citations: [{ title: '官方定价', url: 'https://docs.example/price' }],
  }, { id: 'u3', conversationId: 'dm-alpha', authorId: 'user', text: '帮我查官方月付价格', createdAt: 3, status: 'done' })
  const [today] = vault.vault('alpha').logs
  assert.ok(today)
  const logText = vault.readLog('alpha', today)
  assert.doesNotMatch(logText, /噪声过程词|秒回收到|⚠️ 超时/)
  assert.match(logText, /来源：官方定价 \(https:\/\/docs\.example\/price\)/)

  for (let i = 1; i <= 25; i++) vault.recordCanvasLink('alpha', `画布-${i}`, `cid-${i}`)
  assert.deepEqual(vault.listProjects('alpha'), ['_canvases'])
  const canvases = vault.readProject('alpha', '_canvases')
  assert.match(canvases, /cid-25/)
  assert.doesNotMatch(canvases, /cid-1\b/)

  const searchRes = JSON.parse(await run('BotMemoryRead', { target: 'search', query: '49 元' })) as {
    results: { source: string; date?: string; excerpt: string }[]
  }
  assert.ok(searchRes.results.some((item) => item.source === `logs/${today}.md` && item.excerpt.includes('帮我查官方月付价格') && item.excerpt.includes('49 元')))
  const cjkSearch = JSON.parse(await run('BotMemoryRead', { target: 'search', query: '官方月付价格' })) as {
    results: { source: string; excerpt: string }[]
  }
  assert.ok(cjkSearch.results.some((item) => item.excerpt.includes('49 元/月')))
})

test('FetchUrl blocks cloud metadata SSRF and rejects binary or oversized responses', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'grokbot-fetch-sec-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  await assert.rejects(runLocalTool('FetchUrl', { url: 'http://169.254.169.254/latest/meta-data/' }, dir, false, t.signal), /元数据/)
  t.mock.method(globalThis, 'fetch', async () => new Response('png-bytes', { status: 200, headers: { 'content-type': 'image/png' } }))
  await assert.rejects(runLocalTool('FetchUrl', { url: 'https://cdn.example/a.png' }, dir, false, t.signal), /二进制/)
})

test('Windows computer tools list file metadata, report system capacity and separate command stdout/stderr and status', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'grokbot-tools-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(path.join(dir, 'nested'))
  writeFileSync(path.join(dir, 'nested', 'file.txt'), 'hello')
  const run = async (name: string, args: Record<string, unknown> = {}) => JSON.parse(await runLocalTool(name, args, dir, false, t.signal))
  const listing = await run('ListDir', { path: '.', depth: 2 })
  const file = listing.entries.find((item: { path: string }) => item.path === path.join('nested', 'file.txt'))
  assert.equal(file.size, 5)
  assert.ok(Date.parse(file.modifiedAt) > 0)
  await assert.rejects(run('ListDir', { path: '..' }), /outside/)
  const result = await run('run_command', { cwd: 'nested', command: process.platform === 'win32' ?
    "[Console]::WriteLine((Get-Location).Path); [Console]::Error.WriteLine('stderr-check'); exit 7" : "pwd; echo stderr-check >&2; exit 7" })
  assert.equal(result.exitCode, 7)
  assert.equal(result.stdout.trim(), path.join(dir, 'nested'))
  assert.equal(result.stderr.trim(), 'stderr-check')
  const system = await run('SystemInfo')
  assert.equal(system.platform, process.platform)
  assert.ok(system.cpu.logicalCores > 0 && system.memory.totalBytes > 0 && system.disk.totalBytes > 0)
  assert.ok(Array.isArray(system.gpu) && Array.isArray(system.listeningPorts))
  t.mock.method(globalThis, 'fetch', async () => Response.json({ message: '<保留原始 JSON>' }))
  assert.deepEqual(await run('FetchUrl', { url: 'http://127.0.0.1:3308/health' }),
    { status: 200, contentType: 'application/json', body: '{"message":"<保留原始 JSON>"}' })
})

test('FetchUrl cleans HTML navigation and scripts while preserving finalUrl', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'grokbot-html-fetch-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  t.mock.method(globalThis, 'fetch', async () => new Response(
    '<html><head><script>var x=1;</script></head><body><nav>顶部菜单</nav><main><p>官方现行&nbsp;价格&amp;说明</p></main><footer>版权声明</footer></body></html>',
    { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }))
  const htmlRes = JSON.parse(await runLocalTool('FetchUrl', { url: 'https://docs.example/page' }, dir, false, t.signal))
  assert.equal(htmlRes.finalUrl, 'https://docs.example/page')
  assert.match(htmlRes.body, /官方现行 价格&说明/)
  assert.doesNotMatch(htmlRes.body, /var x=1|顶部菜单|版权声明/)
})

test('ListDir matches nested globs, read_file rejects oversized files and recursive tools skip links', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'grokbot-globs-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const workspace = path.join(root, 'work')
  const outside = path.join(root, 'outside')
  for (const dir of [path.join(workspace, 'nested'), outside]) mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(workspace, 'root.ts'), 'unique-marker')
  writeFileSync(path.join(workspace, 'nested', 'child.ts'), 'unique-marker')
  writeFileSync(path.join(workspace, 'nested', 'unused.md'), 'markdown')
  writeFileSync(path.join(outside, 'escape.ts'), 'unique-marker')
  writeFileSync(path.join(workspace, 'large.txt'), Buffer.alloc(2_000_001, 'x'))
  symlinkSync(outside, path.join(workspace, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
  const run = (name: string, args: Record<string, unknown>) => runLocalTool(name, args, workspace, false, t.signal)
  const listing = JSON.parse(await run('ListDir', { pattern: '**/*.ts' })) as { entries: { path: string }[] }
  assert.deepEqual(new Set(listing.entries.map((item) => item.path)), new Set(['root.ts', path.join('nested', 'child.ts')]))
  assert.match(await run('read_file', { path: 'large.txt' }), /exceeds 2,000,000 bytes/)
  assert.match(await run('read_file', { path: 'root.ts' }), /unique-marker/)
  const matches = await run('search_files', { pattern: 'unique-marker' })
  assert.match(matches, /nested\/child.ts:1: unique-marker/)
  assert.doesNotMatch(matches, /escape|linked/)
  assert.deepEqual(new Set((await run('list_files', { pattern: '**/*.ts' })).split('\n')),
    new Set(['root.ts', 'nested/child.ts']))
})

test('HTTP lifecycle creates and deletes a vault, persists render:update, and clears context while keeping logs', { timeout: 20_000 }, async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'grokbot-api-test-'))
  const postedPrompts: string[] = []
  let renderCount = 0
  let sentChoice = false
  let pickedImageTool = false
  let batchSubmits = 0
  let repairSubmits = 0
  let unconfirmedSubmits = 0
  let diagnosticIssued = false
  let replacementAvailable = false
  let missingImageReads = 0
  let finishBatch = false
  let finishFirstAnswer: (() => void) | undefined
  let finishResearch: (() => void) | undefined
  let finishReverse: (() => void) | undefined
  const detailedReport = '两套方案都能用。B 方案的月费为 60 元，A 方案的月费为 90 元。' + '这里是只在交接原文中保留的调研附录。'.repeat(40)
  const summaries: { userRequest?: string; report: string }[] = []
  let waitedToolReply = ''
  const routineCalls = new Map<string, Record<string, unknown>>()
  const routineResults = new Map<string, string>()
  const outsideDir = mkdtempSync(path.join(tmpdir(), 'grokbot-external-tools-'))
  t.after(() => rmSync(outsideDir, { recursive: true, force: true }))
  const outsideFile = path.join(outsideDir, 'outside-workspace.txt')
  writeFileSync(outsideFile, '工作目录外的验收文件')
  const teamToolCalls = [
    { name: 'CreateBot', args: { name: '协作验收 Bot', role: '测试', personality: '简洁回复' } },
    { name: 'CreateGroupChat', args: { name: '协作验收群', memberNamesOrIds: ['initial', 'routine-worker'] } },
    { name: 'SpawnSubAgent', args: { tasks: [{ title: '独立核对', instruction: '子任务验收输入' }] } },
    { name: 'read_file', args: { path: outsideFile } },
  ]
  const teamToolReceipts: string[] = []
  const chatRequests: { latest: string; effort?: string; tools?: boolean; backlog?: boolean }[] = []
  const upstream = createServer(async (req, res) => {
    const send = (body: object, status = 200) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
    if (req.url === '/chat/completions') {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (body.messages[0]?.content.includes('报告一次后台制作异常')) {
        diagnosticIssued = true
        const facts = JSON.parse(body.messages[1].content)
        if (facts.reason.includes('已经发送的图片')) return send({
          choices: [{ message: { content: '我确认了这张图打不开，正在处理这张。' } }],
        })
        return send({ choices: [{ message: { content: facts.reason.includes('接单回执') ?
          '工作台没给我接单回执，这笔先保留记录。' : '工作台刚才拒单，现在它恢复了。我再提交一次。' } }] })
      }
      const history = body.messages.slice(1)
        .filter((message: { role?: string }) => message.role === 'user' || message.role === 'assistant')
        .map((message: { content?: unknown }) => typeof message.content === 'string' ? message.content : '')
        .join('\n\n')
      if (body.messages[0]?.content.includes('你是静默日程规划器')) {
        assert.equal(body.tools, undefined)
        const { request: spoken, defaultAgentId } = JSON.parse(history)
        const plan = spoken.includes('回归每日任务') ? { kind: 'create', name: '每日任务回归', agentId: defaultAgentId,
          cron: '0 9 * * 1-5', instruction: '汇报工作台状态' } :
          spoken.includes('回归一次提醒') ? { kind: 'create', name: '一次提醒回归', agentId: defaultAgentId,
            cron: '', delayMinutes: 10, instruction: '提醒检查成品' } :
            spoken.includes('回归主动跟进') ? { kind: 'create', name: '主动跟进回归', agentId: defaultAgentId,
              cron: '0 9 * * *', instruction: '检查项目更新，有变化再汇报' } :
              spoken.includes('回归混合日程') ? { kind: 'create', name: '混合日程回归', agentId: defaultAgentId,
                delayMinutes: 30, instruction: '提醒检查成品', continueChat: true } : { kind: 'none' }
        return send({ choices: [{ message: { content: JSON.stringify(plan) } }] })
      }
      const lastUserLine = [...history.matchAll(/^\[You\]: (.+)$/gm)].at(-1)?.[1]
      if (history === '子任务验收输入') {
        assert.equal(body.tools, undefined)
        return send({ choices: [{ message: { content: '子任务已核对。' } }] })
      }
      if (lastUserLine === '回归平权工具执行') {
        const receipts = body.messages.filter((message: { role: string; content: string }) => message.role === 'tool')
        const names = body.tools.flatMap((tool: { function?: { name: string } }) => tool.function ? [tool.function.name] : []) as string[]
        if (!receipts.length && names.includes('UnlockTools') && !names.includes('read_file')) {
          return send({ choices: [{ message: { tool_calls: [{ id: 'unlock-computer', type: 'function',
            function: { name: 'UnlockTools', arguments: JSON.stringify({ groups: ['computer'] }) },
          }] }, finish_reason: 'tool_calls' }] })
        }
        const toolResults = receipts.filter((message: { content: string }) => !message.content.includes('unlockedGroups'))
        if (toolResults.length) {
          teamToolReceipts.push(...toolResults.map((message: { content: string }) => message.content))
          return send({ choices: [{ message: { content: '平权工具执行完毕。' } }] })
        }
        for (const tool of teamToolCalls) assert.ok(names.includes(tool.name), tool.name)
        return send({ choices: [{ message: { tool_calls: teamToolCalls.map(({ name, args }, index) => ({
          id: 'equal-tools-' + index, type: 'function', function: { name, arguments: JSON.stringify(args) },
        })) }, finish_reason: 'tool_calls' }] })
      }
      if (lastUserLine?.startsWith('回归混合日程')) {
        assert.match(history, /已安排「混合日程回归」/)
        return send({ choices: [{ message: { content: '巴黎。' } }] })
      }
      const routineArgs = lastUserLine && routineCalls.get(lastUserLine)
      if (routineArgs && lastUserLine) {
        assert.ok(body.tools?.some((tool: { function?: { name: string } }) => tool.function?.name === 'ManageRoutine'))
        assert.match(body.messages[0].content, /定时任务用 ManageRoutine 查询、创建、修改或删除.*变更成功后简短确认/)
        const receipt = body.messages.findLast((message: { role: string }) => message.role === 'tool')
        if (receipt) {
          routineResults.set(lastUserLine, receipt.content)
          return send({ choices: [{ message: { content: '已核对定时任务回执。' } }] })
        }
        return send({ choices: [{ message: { tool_calls: [{ id: 'manage-routine', type: 'function',
          function: { name: 'ManageRoutine', arguments: JSON.stringify(routineArgs) },
        }] }, finish_reason: 'tool_calls' }] })
      }
      if (lastUserLine?.startsWith('核对队友状态与本机工具')) {
        const moved = lastUserLine.includes('移组以后')
        const receipt = body.messages.findLast((message: { role: string }) => message.role === 'tool')
        if (receipt) {
          assert.deepEqual(JSON.parse(receipt.content), {
            selfId: 'new-bot',
            departments: ['空目录小组', '工作小组'],
            bots: [
              { id: 'initial', name: '原有 Bot', department: '工作小组', status: '空闲' },
              { id: 'new-bot', name: '新 Bot', department: moved ? null : '工作小组', status: '处理中' },
            ],
          })
          return send({ choices: [{ message: { content: moved ? '移组状态已核对。' : '队友状态已核对。' } }] })
        }
        assert.ok(body.tools?.some((tool: { function?: { name: string } }) => tool.function?.name === 'run_command'))
        return send({ choices: [{ message: { tool_calls: [{ id: 'list-bots', type: 'function',
          function: { name: 'ListBots', arguments: '{}' },
        }] }, finish_reason: 'tool_calls' }] })
      }
      if (body.messages[0]?.content.includes('"queueTask":false')) {
        assert.equal(body.tools, undefined)
        assert.equal(body.thinking.type, 'disabled')
        const { userMessage, liveTaskStatus } = JSON.parse(history)
        const quick = userMessage === '等等，顺便问一下你是谁？' ? { reply: '我是小恶魔，这句可以先回你。', queueTask: false } :
          userMessage === '现在进度怎么样？' ? { reply: liveTaskStatus.handoffs.map((task: { target: string }) => task.target).join('、') +
            '还在处理派下去的任务。', queueTask: false } : { reply: '收到，我接着处理。', queueTask: true }
        return send({ choices: [{ message: { content: JSON.stringify(quick) } }] })
      }
      if (body.messages[0]?.content.includes('你刚收到同事完成的内部交接报告')) {
        assert.equal(body.tools, undefined)
        const facts = JSON.parse(body.messages[1].content) as { userRequest?: string; report: string }
        summaries.push(facts)
        if (facts.report === detailedReport) return send({ choices: [{ message: { content: '选 B，每月省 30 元。' } }] })
        return send({ choices: [{ message: { content: `协作回传：${facts.report}` } }] })
      }
      if (body.messages[0]?.content.includes('你是回归研究员，来自') && history.includes('查清楚这个回归问题')) {
        finishResearch = () => { send({ choices: [{ message: { content: '第一份查证已经完成。' }, finish_reason: 'stop' }] }) }
        return
      }
      if (body.messages[0]?.content.includes('你是回归小恶魔，来自') &&
        history.lastIndexOf('回归等待请求') > history.lastIndexOf('回归同步对比任务')) {
        finishReverse = () => { send({ choices: [{ message: { content: '反向协作已完成。' }, finish_reason: 'stop' }] }) }
        return
      }
      if (body.messages[0]?.content.includes('你是回归小恶魔，来自') && history.includes('回归同步对比任务')) {
        return send({ choices: [{ message: { content: detailedReport }, finish_reason: 'stop' }] })
      }
      if (history.includes('当前消息明确引用') && history.includes('回归追查选项')) {
        return send({ choices: [{ message: { content: '@回归研究员 请查清楚这个回归问题，并回复证据。' }, finish_reason: 'stop' }] })
      }
      if (history.includes('[You]: 回归创建协作卡')) {
        return send({ choices: [{ message: { content: '请选择。\n<bot-choices>{"question":"怎样跟进？","options":["回归追查选项","结束"]}</bot-choices>' } }] })
      }
      if (history.lastIndexOf('[You]: 回归反向等待') > history.lastIndexOf('[You]: 回归同步比较哪套省钱')) {
        return send({ choices: [{ message: { tool_calls: [{ type: 'function', id: 'reverse-handoff',
          function: { name: 'MessageBot', arguments: JSON.stringify({
            targets: ['回归小恶魔'], message: '回归等待请求', waitForReply: true,
          }) } }] }, finish_reason: 'tool_calls' }] })
      }
      if (history.includes('[You]: 回归同步比较哪套省钱')) {
        const receipt = body.messages.findLast((message: { role: string }) => message.role === 'tool')
        if (receipt) {
          waitedToolReply = receipt.content
          return send({ choices: [{ message: { content: '选 B，每月省 30 元。' }, finish_reason: 'stop' }] })
        }
        return send({ choices: [{ message: { tool_calls: [{ type: 'function', id: 'wait-for-summary',
          function: { name: 'MessageBot', arguments: JSON.stringify({
            targets: ['回归小恶魔'], message: '回归同步对比任务', waitForReply: true,
          }) } }] }, finish_reason: 'tool_calls' }] })
      }
      const latest = [...history.matchAll(/\[You\]: (回归批量直出|回归聊天第一句|回归聊天第二句|回归制作恢复|回归回执不明)/g)].at(-1)?.[1]
      if (latest) {
        const toolReceipt = body.messages.some((message: { role: string }) => message.role === 'tool')
        chatRequests.push({ latest, effort: body.reasoning_effort, tools: !!body.tools?.length, backlog: history.includes('回归聊天第二句') })
        if (latest === '回归批量直出' && !toolReceipt) {
          const call = { type: 'function', function: { name: 'MiniMaxGenerate',
            arguments: JSON.stringify({ tool: 'generate_image', prompt: '两张键盘摆拍图', count: 2 }) } }
          return send({ choices: [{ message: { tool_calls: [{ ...call, id: 'batch-render-1' }, { ...call, id: 'batch-render-2' }] }, finish_reason: 'tool_calls' }] })
        }
        if ((latest === '回归制作恢复' || latest === '回归回执不明') && !toolReceipt) {
          return send({ choices: [{ message: { tool_calls: [{ type: 'function', id: 'repair-fixture-call',
            function: { name: 'MiniMaxGenerate', arguments: JSON.stringify({ tool: 'generate_image',
              prompt: latest === '回归制作恢复' ? '恢复测试' : '回执测试' }) },
          }] }, finish_reason: 'tool_calls' }] })
        }
        if (latest === '回归聊天第一句') {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          const part = (content: string) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`
          res.write(part('第一句 '))
          finishFirstAnswer = () => { res.end(part('分别答。') + 'data: [DONE]\n\n') }
          return
        }
        return send({ choices: [{ message: { content: toolReceipt ? '[skip]' : '第二句单独答。' }, finish_reason: 'stop' }] })
      }
      if (body.messages[0]?.content.includes('首次与用户见面')) {
        return send({ choices: [{ message: { content: '你好，我可以帮你核对账目。\n<bot-choices>{"question":"想先做什么？","options":["检查记账","整理收支"]}</bot-choices>' } }] })
      }
      postedPrompts.push(JSON.stringify(body.messages))
      if (!sentChoice && JSON.stringify(body.messages).includes('演示选择卡')) {
        sentChoice = true
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        for (const content of ['先选一个。\n<bot-', 'choices>{"question":"用哪种画风？",', '"options":["写实人像，半身、柔光","国风插画，竖版"]}</bot-choices>']) {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`)
        }
        return res.end('data: [DONE]\n\n')
      }
      if (sentChoice && JSON.stringify(body.messages.filter((message: { role: string }) => message.role === 'user').at(-1)).includes('写实人像，半身、柔光') && !body.messages.some((message: { role: string }) => message.role === 'tool')) {
        pickedImageTool = !!body.tools?.some((tool: { function?: { name: string } }) => tool.function?.name === 'MiniMaxDirector') && body.messages[0].content.includes('点选卡片')
        return send({ choices: [{ message: { tool_calls: [{ id: 'image-choice-call', type: 'function', function: {
          name: 'MiniMaxDirector', arguments: JSON.stringify({ task: '写实人像，半身、柔光', kind: 'image', aspectRatio: '3:4' }),
        } }] }, finish_reason: 'tool_calls' }] })
      }
      if (JSON.stringify(body.messages).includes('请 Bot 直接导演出图') && !JSON.stringify(body.messages.filter((message: { role: string }) => message.role === 'user').at(-1)).includes('请描述引用的图') &&
          !body.messages.some((message: { role: string }) => message.role === 'tool')) {
        return send({ choices: [{ message: { tool_calls: [{ id: 'director-call', type: 'function', function: {
          name: 'MiniMaxDirector', arguments: JSON.stringify({ task: '请 Bot 直接导演出图', kind: 'image', aspectRatio: '4:3' }),
        } }] }, finish_reason: 'tool_calls' }] })
      }
      send({ choices: [{ message: { content: '可归档的 Bot 回复。' } }] })
    } else if (req.url === '/api/jobs' && req.method === 'POST') {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      const input = JSON.parse(Buffer.concat(chunks).toString('utf8')).input
      if (input.prompt === '回执测试') {
        unconfirmedSubmits++
        return send({ ok: true, status: 'queued' }, 202)
      }
      if (input.prompt === '恢复测试') {
        if (++repairSubmits === 1) return send({ ok: false, error_code: 'COMFY_UNAVAILABLE', message: '渲染服务暂时不可用' }, 503)
        assert.ok(diagnosticIssued, 'the diagnostic is generated before the safe resubmission')
        return send({ ok: true, job_id: 'keyboard-repaired', status: 'queued' }, 202)
      }
      batchSubmits++
      send({ ok: true, batch_id: 'keyboards', jobs: [{ job_id: 'keyboard-a' }, { job_id: 'keyboard-b' }], status: 'queued' }, 202)
    } else if (req.url === '/api/models' || req.url === '/api/generation-status') {
      send({ ok: true, active: [] })
    } else if (/^\/api\/jobs\/keyboard-(?:[ab]|repaired)\/output$/.test(req.url ?? '')) {
      const job = req.url!.split('/')[3]
      send({ ok: true, output: { asset_id: replacementAvailable && job === 'keyboard-a' ? 'replacement-keyboard-asset' : job + '-asset' } })
    } else if (/^\/api\/jobs\/keyboard-(?:[ab]|repaired)$/.test(req.url ?? '')) {
      send({ ok: true, job: { status: finishBatch ? 'completed' : 'running', progress: 12,
        input: { prompt: `网关保存的 ${req.url!.split('/').at(-1)} 原词` } } })
    } else if (req.url === '/api/assets/replacement-keyboard-asset/file') {
      assert.equal(req.headers.range, 'bytes=0-31')
      res.writeHead(206, { 'content-type': 'image/png' }).end()
    } else if (/^\/api\/assets\/keyboard-[ab]-asset\/file$/.test(req.url ?? '')) {
      missingImageReads++
      send({ ok: false }, 404)
    } else if (req.url === '/api/canvases') {
      send({ ok: true, canvases: [{ id: 'test-canvas', title: '新 Bot' }, { id: 'test-art-canvas', title: '作图测试' }] })
    } else if (/^\/api\/canvases\/test-(?:art-)?canvas\/memory$/.test(req.url ?? '')) {
      send({ ok: true, memory: { premise: '测试' } })
    } else if (/^\/api\/canvases\/test-(?:art-)?canvas$/.test(req.url ?? '')) {
      send({ ok: true, canvas: { nodes: Array.from({ length: renderCount }, (_, index) =>
        ({ id: 'image' + (index + 1), type: 'image', status: 'completed', assetId: 'final-image' + (index + 1) })) } })
    } else if (req.url === '/api/assets/final-image2/thumbnail') {
      res.writeHead(200, { 'content-type': 'image/png' }).end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64'))
    } else if (req.url?.endsWith('/agent/dispatch')) {
      const id = 'image' + ++renderCount
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: ' + JSON.stringify({ type: 'result', touched_node_ids: [id] }) + '\n\n')
    } else send({ ok: false, message: 'unexpected mock route' }, 404)
  })
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const upstreamAddress = upstream.address()
  assert.ok(upstreamAddress && typeof upstreamAddress !== 'string')
  const upstreamUrl = `http://127.0.0.1:${upstreamAddress.port}`
  const teamFile = path.join(dir, 'team.json')
  const legacyTeam = JSON.stringify({
    company: '测试办公室',
    departments: ['空目录小组'],
    skills: { storyboard: { name: '分镜脚本', description: '分镜交付', body: '输出镜号与景别。', preset: true } },
    providers: { deepseek: { kind: 'openai', label: 'Mock', baseUrl: upstreamUrl }, 'legacy-codex': { kind: 'codex' } },
    agents: [{ id: 'initial', name: '原有 Bot', role: '测试', personality: '做测试', color: '#abc', provider: 'legacy-codex' }],
    settings: { contextWindowMessages: 2, minimaxGatewayUrl: upstreamUrl },
  })
  writeFileSync(teamFile, legacyTeam)
  const child = spawn(process.execPath, [fileURLToPath(new URL('./index.js', import.meta.url))], { windowsHide: true, env: {
    ...process.env, NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', CREWDESK_TEAM: teamFile, CREWDESK_DATA: dir,
    MINIMAX_GATEWAY_URL: upstreamUrl, CREWDESK_TOKEN: '', OPENGROKBOT_TOKEN: '', VOICE_SENSEVOICE_DIR: path.join(dir, 'unused-asr'),
  } })
  const closed = once(child, 'exit')
  const eventAbort = new AbortController()
  t.after(async () => {
    eventAbort.abort()
    child.kill()
    await closed
    upstream.closeAllConnections()
    upstream.close()
    rmSync(dir, { recursive: true, force: true })
  })
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
  const base = await Promise.race([
    (async () => {
      let startup = ''
      for await (const chunk of child.stdout) {
        startup += String(chunk)
        const match = /online at (http:\/\/127\.0\.0\.1:\d+)/.exec(startup)
        if (match?.[1]) return match[1]
      }
      throw new Error(stderr || '服务器未启动')
    })(),
    closed.then(() => { throw new Error(stderr || '服务器提前退出') }),
  ])
  const request = async <T>(route: string, method = 'GET', body?: object): Promise<T> => {
    const response = await fetch(`${base}${route}`, { method, signal: t.signal,
      ...(body ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}) })
    const result = await response.json()
    assert.ok(response.ok, `${route} HTTP ${response.status} ${JSON.stringify(result)}`)
    return result as T
  }
  const startupState = await request<AppState>('/api/state')
  assert.deepEqual(Object.keys(startupState.team.providers), ['deepseek'])
  assert.equal(startupState.team.agents[0]?.provider, 'deepseek')
  assert.equal(Object.hasOwn(startupState, 'account'), false)
  assert.equal(readFileSync(teamFile, 'utf8'), legacyTeam)
  const rejectedProvider = await fetch(`${base}/api/team/providers/legacy-codex`, {
    method: 'PUT', signal: t.signal, headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'codex' }),
  })
  assert.equal(rejectedProvider.status, 400)
  assert.equal(readFileSync(teamFile, 'utf8'), legacyTeam)
  assert.ok(existsSync(path.join(dir, 'bots', 'initial', 'memory.md')))
  await request('/api/team/agents', 'POST', { id: 'new-bot', name: '新 Bot', role: '测试', color: '#fff', personality: '中文响应', provider: 'deepseek', tools: ['MiniMaxDirector'] })
  let welcome: Message | undefined
  for (let i = 0; i < 100 && !welcome; i++) {
    welcome = (await request<AppState>('/api/state')).conversations.find((item) => item.id === 'dm-new-bot')?.messages.find((item) => item.status === 'done')
    if (!welcome) await delay(15, undefined, { signal: t.signal })
  }
  assert.match(welcome?.text ?? '', /你好/)
  assert.deepEqual(welcome?.choiceCard?.options, ['检查记账', '整理收支'])
  const vault = '/api/bots/new-bot/vault'
  const chat = '/api/conversations/dm-new-bot'
  const created = await request<BotVault>(vault)
  for (const file of ['projects', 'logs', 'memory.md']) assert.ok(existsSync(path.join(created.path, file)))
  await request(`${vault}/memory`, 'PUT', { content: '核心记忆保持' })
  await request(`${vault}/project`, 'PUT', { name: '演示项目', content: '项目记忆保持' })
  const eventsResponse = await fetch(`${base}/api/events`, { signal: eventAbort.signal })
  const received: ServerEvent[] = []
  const reader = eventsResponse.body!.pipeThrough(new TextDecoderStream()).getReader()
  void (async () => {
    let buffer = ''
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += value
        const frames = buffer.split('\n\n')
        buffer = frames.pop() ?? ''
        for (const frame of frames) if (frame.startsWith('data: ')) received.push(JSON.parse(frame.slice(6)))
      }
    } catch (err) { if (!eventAbort.signal.aborted) throw err }
  })()
  const wait = async (completed: () => boolean, timeoutMs = 1800) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (completed()) return
      await delay(15, undefined, { signal: t.signal })
    }
    assert.fail(`没有收到预期事件。服务端日志 ${stderr}`)
  }
  await request(`${chat}/messages`, 'POST', { text: '/分镜脚本 明确指令原文' })
  await wait(() => received.some((event) => event.type === 'message:done' && event.message.authorId === 'new-bot'))
  assert.match(postedPrompts[0] ?? '', /镜号.*景别/)
  const beforeClear = await request<BotVault>(vault)
  assert.equal(beforeClear.contextMessages, 2)
  assert.ok(beforeClear.contextTokens > 0 && beforeClear.logs.length === 1)
  const logPath = path.join(created.path, 'logs', `${beforeClear.logs[0]}.md`)
  const before = readFileSync(logPath, 'utf8')
  assert.match(before, /明确指令原文/)
  assert.match(before, /可归档的 Bot 回复/)
  assert.deepEqual(await request('/api/bots/new-bot/clear-context', 'POST'), { ok: true, contextMessages: 0, contextTokens: 0 })
  assert.equal((await request<BotVault>(vault)).contextTokens, 0)
  assert.equal(readFileSync(logPath, 'utf8'), before)
  assert.equal((await request<{ content: string }>(`${vault}/log/${beforeClear.logs[0]}`)).content, before)
  assert.equal((await request<{ content: string }>(`${vault}/project?name=${encodeURIComponent('演示项目')}`)).content, '项目记忆保持')
  await request(`${chat}/messages`, 'POST', { text: '新对话输入' })
  await wait(() => received.filter((event) => event.type === 'message:done' && event.message.authorId === 'new-bot').length === 2)
  assert.doesNotMatch(postedPrompts[1] ?? '', /明确指令原文|可归档的 Bot 回复/)
  assert.match(postedPrompts[1] ?? '', /核心记忆保持/)
  const contextClearStart = received.length
  await request(`${chat}/clear-context`, 'POST')
  await wait(() => received.slice(contextClearStart).some((event) => event.type === 'conversation:upsert' &&
    event.conversation.id === 'dm-new-bot' && event.conversation.messages.length === 0 && !!event.conversation.contextClearedAt))
  assert.ok(!received.slice(contextClearStart).some((event) => event.type === 'team'))
  const cleared = (await request<AppState>('/api/state')).conversations.find((item) => item.id === 'dm-new-bot')
  // 清空上下文现在连消息一起清（Bot 日志与记忆仍保留，见上面的 vault 断言）。
  assert.equal(cleared?.messages.length, 0)
  assert.deepEqual(cleared?.sessions, {})
  assert.ok(cleared?.contextClearedAt)

  await request(`${chat}/render`, 'POST', { task: '画幅测试', kind: 'image', aspectRatio: '4:3' })
  await wait(() => received.some((event) => event.type === 'render:update' && event.task.progress === 100))
  const render = received.filter((event) => event.type === 'render:update')
  assert.equal(render[0]?.task.progress, 0)
  assert.equal(render[0]?.task.samplingProgress, undefined)
  assert.ok(render.every((event) => event.task.aspectRatio === '4:3' && event.task.conversationId === 'dm-new-bot'))
  const persisted = (await request<AppState>('/api/state')).conversations.find((item) => item.id === 'dm-new-bot')?.messages.at(-1)?.renderTasks?.[0]
  assert.equal(persisted?.media?.assetId, 'final-image1')
  assert.equal(persisted?.stage, 'completed')
  await request(`${chat}/messages`, 'POST', { text: '请 Bot 直接导演出图' })
  await wait(() => received.filter((event) => event.type === 'render:update' && event.task.stage === 'completed').length === 2)
  await wait(() => received.some((event) => event.type === 'message:done' && event.message.renderTasks?.[0]?.media?.assetId === 'final-image2'))
  await wait(() => postedPrompts.at(-1)?.includes('director-call') ?? false)
  assert.match(postedPrompts.at(-1) ?? '', /director-call.*messageId/)
  const linked = (await request<AppState>('/api/state')).conversations.find((item) => item.id === 'dm-new-bot')
  assert.equal(linked?.minimaxCanvasId, 'test-canvas')
  assert.ok(received.some((event) => event.type === 'conversation:upsert' &&
    event.conversation.id === linked?.id && event.conversation.minimaxCanvasId === 'test-canvas'))
  const mediaMessage = linked?.messages.find((message) => message.renderTasks?.some((task) => task.media?.assetId === 'final-image2'))
  assert.ok(mediaMessage)
  await request('/api/bots/new-bot/clear-context', 'POST')
  await request(`${chat}/messages`, 'POST', { text: '请描述引用的图', replyTo: { messageId: mediaMessage.id, authorId: 'wrong-author', excerpt: 'wrong-text' } })
  await wait(() => postedPrompts.some((prompt) => prompt.includes('请描述引用的图') && prompt.includes('data:image/png;base64,')))
  const quoted = postedPrompts.find((prompt) => prompt.includes('请描述引用的图')) ?? ''
  assert.match(quoted, /final-image2/)
  assert.doesNotMatch(quoted, /wrong-author|wrong-text/)
  const upload = async (name: string) => {
    const response = await fetch(`${base}/api/uploads/dm-new-bot/${name}`, {
      method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: 'fixture',
    })
    assert.equal(response.status, 200)
    return (await response.json() as { attachment: Attachment }).attachment
  }
  const exclusive = await upload('exclusive.txt')
  const shared = await upload('shared.txt')
  await t.test('Uploads stream to disk and remove empty, oversized and interrupted files', async () => {
    assert.equal(exclusive.mime, 'text/plain')
    assert.equal(exclusive.size, 7)
    assert.equal(readFileSync(exclusive.path, 'utf8'), 'fixture')
    const uploadDir = path.dirname(exclusive.path)
    const saved = readdirSync(uploadDir)
    const url = `${base}/api/uploads/dm-new-bot`
    const empty = await fetch(`${url}/empty.txt`, { method: 'PUT', body: '', signal: t.signal })
    assert.equal(empty.status, 400)
    assert.deepEqual(await empty.json(), { error: 'empty upload' })
    assert.deepEqual(readdirSync(uploadDir), saved)

    const chunk = new Uint8Array(1024 * 1024)
    let megabytes = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (megabytes++ < 60) controller.enqueue(chunk)
        else {
          controller.enqueue(new Uint8Array(1))
          controller.close()
        }
      },
    })
    const streaming: RequestInit & { duplex: 'half' } = { method: 'PUT', body, duplex: 'half', signal: t.signal }
    const oversized = await fetch(`${url}/oversized.bin`, streaming)
    assert.equal(oversized.status, 413)
    assert.deepEqual(await oversized.json(), { error: 'upload exceeds 60 MB' })
    assert.deepEqual(readdirSync(uploadDir), saved)

    const partial = httpRequest(`${url}/interrupted.txt`, { method: 'PUT', headers: { 'transfer-encoding': 'chunked' } })
    partial.on('error', () => {})
    partial.write('部分内容')
    try {
      await wait(() => readdirSync(uploadDir).some((name) => name.endsWith('interrupted.txt.part') &&
        statSync(path.join(uploadDir, name)).size > 0))
    } finally { partial.destroy() }
    await wait(() => readdirSync(uploadDir).length === saved.length)
    assert.deepEqual(readdirSync(uploadDir), saved)

    const compressed = await fetch(`${url}/gzip.txt`, {
      method: 'PUT', headers: { 'content-encoding': 'gzip' }, body: new Uint8Array(gzipSync('压缩上传')), signal: t.signal,
    })
    assert.equal(compressed.status, 200)
    const { attachment } = await compressed.json() as { attachment: Attachment }
    assert.equal(readFileSync(attachment.path, 'utf8'), '压缩上传')
    assert.equal(attachment.size, Buffer.byteLength('压缩上传'))
  })
  const groupEventStart = received.length
  const { conversation: group } = await request<{ conversation: Conversation }>('/api/conversations', 'POST', {
    name: '保留的群聊', memberIds: ['initial', 'new-bot'], groupMode: 'mentions-only',
  })
  const groupRoute = '/api/conversations/' + group.id
  await request(groupRoute, 'PUT', { pinned: true })
  await wait(() => received.slice(groupEventStart).filter((event) =>
    event.type === 'conversation:upsert' && event.conversation.id === group.id).length === 2)
  assert.ok(received.slice(groupEventStart).some((event) =>
    event.type === 'conversation:upsert' && event.conversation.id === group.id && event.conversation.pinned))
  assert.ok(!received.slice(groupEventStart).some((event) => event.type === 'team'))
  await request('/api/team/agents/initial', 'PUT', { department: '工作小组' })
  await request('/api/team/agents/new-bot', 'PUT', { department: '工作小组' })
  await request(`${chat}/messages`, 'POST', { text: '核对队友状态与本机工具' })
  await wait(() => received.some((event) => event.type === 'message:done' && event.message.text === '队友状态已核对。'))
  await request('/api/team/agents/new-bot', 'PUT', { department: '' })
  await request(`${chat}/messages`, 'POST', { text: '核对队友状态与本机工具，移组以后' })
  await wait(() => received.some((event) => event.type === 'message:done' && event.message.text === '移组状态已核对。'))
  const { message: sharedMessage } = await request<{ message: Message }>(`/api/conversations/${group.id}/messages`, 'POST', {
    text: '@原有 Bot 保留此消息和附件', attachments: [shared],
  })
  await request(`${chat}/messages`, 'POST', { text: '回归一次提醒，十分钟后提醒我检查成品' })
  await wait(() => received.some((event) => event.type === 'routines' && event.routines.some((routine) => routine.agentId === 'new-bot')))
  const voicePath = path.join(dir, 'voice', '11111111-1111-1111-1111-111111111111.json')
  writeFileSync(voicePath, JSON.stringify({ id: path.basename(voicePath, '.json'), botId: 'new-bot', conversationId: 'dm-new-bot', rounds: [] }))
  await request('/api/team/agents/new-bot', 'DELETE')
  assert.ok(!existsSync(created.path))
  assert.ok(!existsSync(path.join(dir, 'conversations', 'dm-new-bot.json')))
  assert.ok(!existsSync(voicePath))
  assert.ok(!existsSync(exclusive.path))
  assert.ok(existsSync(shared.path))
  const afterDelete = await request<AppState>('/api/state')
  assert.ok(afterDelete.routines?.every((routine) => routine.agentId !== 'new-bot'))
  const keptGroup = afterDelete.conversations.find((conversation) => conversation.id === group.id)
  assert.deepEqual(keptGroup?.memberIds, ['user', 'initial'])
  assert.ok(keptGroup?.messages.some(({ id }) => id === sharedMessage.id))
  assert.ok(existsSync(path.join(dir, 'bots', 'initial', 'memory.md')))

  const { agent } = await request<{ agent: Agent }>('/api/agents', 'POST', { name: '作图测试' })
  assert.equal(agent.role, '图像制作')
  assert.deepEqual(agent.tools, ['MiniMaxDirector', 'MiniMaxAssets'])
  assert.equal(agent.department, undefined)
  await request(`/api/team/agents/${agent.id}`, 'PUT', { department: '测试部门' })
  await request(`/api/team/agents/${agent.id}`, 'PUT', { department: '' })
  assert.ok((await request<AppState>('/api/state')).team.departments?.includes('测试部门'))
  await request('/api/team/departments/manage', 'POST', { action: 'delete', group: '测试部门' })
  assert.ok(!(await request<AppState>('/api/state')).team.departments?.includes('测试部门'))
  const cardChat = `/api/conversations/dm-${agent.id}/messages`
  await request(cardChat, 'POST', { text: '演示选择卡，我想生成一张图片' })
  const readCard = () => received.findLast((event) => event.type === 'message:done' && event.message.authorId === agent.id && event.message.choiceCard?.question === '用哪种画风？')
  await wait(() => !!readCard())
  const cardEvent = readCard()
  assert.ok(cardEvent?.type === 'message:done')
  const card = cardEvent.message
  assert.equal(card.text, '先选一个。')
  assert.deepEqual(card.choiceCard?.options, ['写实人像，半身、柔光', '国风插画，竖版'])
  assert.doesNotMatch(received.flatMap((event) => event.type === 'message:delta' && event.messageId === card.id ? [event.delta] : []).join(''), /bot-|choices|options/)
  const choice = `${cardChat}/${card.id}/choice`
  const picked = await request<{ message: Message }>(choice, 'POST', { index: 0 })
  assert.equal(picked.message.text, '写实人像，半身、柔光')
  assert.equal(picked.message.replyTo?.choiceIndex, 0)
  assert.equal((await request<{ message: Message }>(choice, 'POST', { index: 0 })).message.id, picked.message.id)
  assert.equal((await fetch(`${base}${choice}`, { method: 'POST', body: '{"index":1}', headers: { 'content-type': 'application/json' } })).status, 409)
  await wait(() => received.some((event) => event.type === 'render:update' && event.task.agentId === agent.id && event.task.stage === 'completed'))
  assert.equal(pickedImageTool, true)
  assert.equal(renderCount, 3)

  const { agent: devil } = await request<{ agent: Agent }>('/api/agents', 'POST', { name: '回归小恶魔' })
  const dm = 'dm-' + devil.id
  const sendToDevil = (text: string) => request(`/api/conversations/${dm}/messages`, 'POST', { text })
  const dmState = async () => (await request<AppState>('/api/state')).conversations.find((item) => item.id === dm)!
  await sendToDevil('回归批量直出')
  await wait(() => chatRequests.filter((item) => item.latest === '回归批量直出').length === 2)
  await wait(() => received.some((event) => event.type === 'round' && event.conversationId === dm && !event.running))
  assert.equal(batchSubmits, 1)
  assert.equal(chatRequests.filter((item) => item.latest === '回归批量直出').length, 2)
  assert.equal(chatRequests[1]?.tools, false, 'a background dispatch allows one tool-free acknowledgement')
  assert.equal(chatRequests[1]?.effort, 'low')
  assert.ok((await dmState()).messages.some((message) => message.status === 'streaming' && message.renderTasks?.length))

  await sendToDevil('回归聊天第一句')
  await wait(() => received.some((event) => event.type === 'message:delta' && event.conversationId === dm && event.delta === '第一句 '))
  await sendToDevil('等等，顺便问一下你是谁？')
  await wait(() => received.some((event) => event.type === 'message:done' && event.message.conversationId === dm &&
    event.message.text === '我是小恶魔，这句可以先回你。'))
  assert.ok((await dmState()).messages.some((message) => message.status === 'streaming' && message.text === '第一句 '))
  await sendToDevil('回归聊天第二句')
  assert.equal(chatRequests.find((item) => item.latest === '回归聊天第二句'), undefined)
  assert.ok(finishFirstAnswer)
  finishFirstAnswer()
  await wait(() => received.some((event) => event.type === 'message:done' && event.message.conversationId === dm &&
    event.message.text === '第二句单独答。'))
  assert.equal(chatRequests.find((item) => item.latest === '回归聊天第一句')?.effort, 'low')
  assert.equal(chatRequests.find((item) => item.latest === '回归聊天第一句')?.backlog, false)
  const during = await dmState()
  assert.ok(during.messages.some((message) => message.text === '第一句 分别答。'))
  assert.ok(during.messages.some((message) => message.status === 'streaming' && message.renderTasks?.length))
  assert.equal(batchSubmits, 1)

  finishBatch = true
  await wait(() => received.some((event) => event.type === 'message:done' && event.message.conversationId === dm &&
    event.message.media?.length === 2), 7000)
  const completedBatch = (await dmState()).messages.find((message) => message.media?.length === 2)
  assert.deepEqual(completedBatch?.media?.map((media) => media.assetId), ['keyboard-a-asset', 'keyboard-b-asset'])
  assert.equal(completedBatch?.renderTasks?.[0]?.stage, 'completed')
  const requestsBeforeLookup = postedPrompts.length
  await sendToDevil('你这张写的什么提示词')
  await wait(() => received.some((event) => event.type === 'message:done' && event.message.conversationId === dm &&
    event.message.text === '这张图记录的提示词是：\n\n网关保存的 keyboard-b 原词'))
  assert.equal(postedPrompts.length, requestsBeforeLookup)

  await sendToDevil('回归制作恢复')
  const report = '工作台刚才拒单，现在它恢复了。我再提交一次。'
  await wait(() => received.some((event) => event.type === 'message:done' && event.message.conversationId === dm && event.message.text === report))
  await wait(() => received.some((event) => event.type === 'message:done' && event.message.conversationId === dm &&
    event.message.media?.some((asset) => asset.assetId === 'keyboard-repaired-asset')), 7000)
  assert.equal(repairSubmits, 2)
  const repaired = (await dmState()).messages.find((message) => message.media?.some((asset) => asset.assetId === 'keyboard-repaired-asset'))
  assert.equal(repaired?.text, '')

  await sendToDevil('回归回执不明')
  await wait(() => received.some((event) => event.type === 'message:done' && event.message.conversationId === dm &&
    event.message.text === '工作台没给我接单回执，这笔先保留记录。'))
  await wait(() => received.some((event) => event.type === 'message:done' && event.message.conversationId === dm &&
    event.message.renderTasks?.some((task) => task.stage === 'failed' && task.prompt === '回执测试')))
  assert.equal(unconfirmedSubmits, 1)

  replacementAvailable = true
  const imageCheck = `/api/conversations/${dm}/messages/${completedBatch!.id}/check-image`
  assert.deepEqual(await request(imageCheck, 'POST', { assetId: 'keyboard-a-asset' }), { status: 'repaired' })
  let fixed = (await dmState()).messages.find((message) => message.id === completedBatch!.id)
  assert.deepEqual(fixed?.media?.map((asset) => asset.assetId), ['replacement-keyboard-asset', 'keyboard-b-asset'])
  assert.equal(fixed?.renderTasks?.[0]?.media?.assetId, 'replacement-keyboard-asset')
  assert.deepEqual(await request(imageCheck, 'POST', { assetId: 'keyboard-b-asset' }), { status: 'withdrawn' })
  fixed = (await dmState()).messages.find((message) => message.id === completedBatch!.id)
  assert.deepEqual(fixed?.media?.map((asset) => asset.assetId), ['replacement-keyboard-asset'])
  assert.equal(fixed?.renderTasks?.[0]?.stage, 'completed')
  assert.equal(missingImageReads, 4)

  const { agent: researcher } = await request<{ agent: Agent }>('/api/agents', 'POST', { name: '回归研究员' })
  await request(`/api/team/agents/${researcher.id}`, 'PUT', { autonomousMode: true })
  await sendToDevil('回归创建协作卡')
  const choiceNotice = () => received.find((event) => event.type === 'message:done' && event.message.conversationId === dm &&
    event.message.choiceCard?.question === '怎样跟进？')
  await wait(() => !!choiceNotice())
  const selected = choiceNotice()
  assert.ok(selected?.type === 'message:done')
  const newThreadEvents = received.length
  await request(`/api/conversations/${dm}/messages/${selected.message.id}/choice`, 'POST', { index: 0 })
  await wait(() => !!finishResearch)
  assert.ok(received.some((event) => event.type === 'message:done' && event.message.conversationId === dm &&
    event.message.botRelay?.targets.some((target) => target.botId === researcher.id)))
  const firstThread = received.slice(newThreadEvents).find((event) => event.type === 'conversation:upsert' &&
    event.conversation.kind === 'bot_dm' && event.conversation.memberIds.includes(researcher.id))
  assert.equal(firstThread?.type, 'conversation:upsert')
  assert.ok(!received.slice(newThreadEvents).some((event) => event.type === 'team'))
  assert.ok(!received.some((event) => event.type === 'message:delta' && event.conversationId === dm && event.delta.startsWith('@回归研究员')))
  await sendToDevil('现在进度怎么样？')
  await wait(() => received.some((event) => event.type === 'message:done' && event.message.conversationId === dm &&
    event.message.text === '回归研究员还在处理派下去的任务。'))
  assert.equal(summaries.length, 0)
  finishResearch!()
  const receivedReport = (id: string, text: string) => received.filter((event) =>
    event.type === 'message:done' && event.message.conversationId === id && event.message.text === text)
  await wait(() => receivedReport(dm, '协作回传：第一份查证已经完成。').length === 1)

  const reverseDm = 'dm-' + researcher.id
  await request(`/api/conversations/${reverseDm}/messages`, 'POST', { text: '回归反向等待' })
  await wait(() => !!finishReverse)
  await request(`/api/conversations/${reverseDm}/stop`, 'POST')
  finishReverse!()
  await wait(() => !received.some((event) => event.type === 'round' && event.conversationId === reverseDm && event.running) ||
    received.some((event) => event.type === 'round' && event.conversationId === reverseDm && !event.running))
  assert.equal(receivedReport(reverseDm, '协作回传：反向协作已完成。').length, 0)
  assert.equal(summaries.length, 1)
  assert.equal(summaries[0]?.userRequest, '怎样跟进？\n回归追查选项')

  const reusedThreadEvents = received.length
  await request(`/api/conversations/${reverseDm}/messages`, 'POST', { text: '回归同步比较哪套省钱' })
  await wait(() => receivedReport(reverseDm, '选 B，每月省 30 元。').length === 1)
  assert.deepEqual(JSON.parse(waitedToolReply), [{ bot: '回归小恶魔', reply: '选 B，每月省 30 元。' }])
  assert.ok(received.slice(reusedThreadEvents).some((event) => event.type === 'conversation:upsert' &&
    event.conversation.id === firstThread.conversation.id))
  assert.ok(!received.slice(reusedThreadEvents).some((event) => event.type === 'team'))
  const stateAfterHandoff = await request<AppState>('/api/state')
  assert.ok(stateAfterHandoff.conversations.some((thread) => thread.kind === 'bot_dm' &&
    thread.messages.some((message) => message.authorId === devil.id && message.text === detailedReport)))
  assert.equal(summaries.at(-1)?.userRequest, '回归同步比较哪套省钱')

  const sendRoutine = (text: string) => request(`/api/conversations/${reverseDm}/messages`, 'POST', { text })
  const getRoutines = async () => (await request<AppState>('/api/state')).routines
  const scheduleAndCheck = async (text: string, name: string, extra?: string) => {
    const beforeState = reducer(initialState, { type: 'state', state: await request<AppState>('/api/state') })
    const before = received.length
    await sendRoutine(text)
    const current = () => received.slice(before)
    await wait(() => current().some((event) => event.type === 'round' && event.conversationId === reverseDm && !event.running))
    const replies = current().flatMap((event) => event.type === 'message:done' && event.message.conversationId === reverseDm &&
      event.message.authorId === researcher.id ? [event.message] : [])
    assert.equal(replies.length, extra ? 2 : 1)
    const confirmation = replies[0]!
    assert.ok(confirmation.text.startsWith(`已安排「${name}」，下次在`), confirmation.text)
    if (extra) assert.equal(replies[1]?.text, extra)
    const chatState = current().reduce((state, event) => reducer(state, { type: 'event', event }), beforeState)
    assert.equal(chatState.conversations.find((conversation) => conversation.id === reverseDm)?.messages
      .find((message) => message.id === confirmation.id)?.text, confirmation.text)
    const state = await request<AppState>('/api/state')
    assert.ok(state.conversations.find((conversation) => conversation.id === reverseDm)?.messages.some((message) => message.id === confirmation.id))
    const logs = path.join(dir, 'bots', researcher.id, 'logs')
    assert.ok(readdirSync(logs).some((file) => {
      const log = readFileSync(path.join(logs, file), 'utf8')
      return log.includes(confirmation.id) && log.includes(confirmation.text)
    }))
  }
  await scheduleAndCheck('回归每日任务：每个工作日早上9点给我汇报工作台状态', '每日任务回归')
  const [daily] = await getRoutines()
  assert.equal(daily?.cron, '0 9 * * 1-5')
  assert.equal(daily?.createdByBotId, researcher.id)
  assert.equal(daily?.conversationId, reverseDm)
  await scheduleAndCheck('回归每日任务：每个工作日早上9点给我汇报工作台状态', '每日任务回归')
  assert.equal((await getRoutines()).length, 1)
  await scheduleAndCheck('回归一次提醒：明天提醒我检查成品', '一次提醒回归')
  const onceRoutine = (await getRoutines()).find((routine) => routine.name === '一次提醒回归')
  assert.ok(onceRoutine?.runAt && onceRoutine.nextRunAt === onceRoutine.runAt && !onceRoutine.cron)
  assert.equal((await fetch(`${base}/api/routines/manual-test`, { method: 'PUT' })).status, 404)
  assert.deepEqual(await request(`/api/routines/${daily!.id}`, 'DELETE'), { ok: true })
  assert.deepEqual((await getRoutines()).map((routine) => routine.id), [onceRoutine.id])
  await scheduleAndCheck('回归主动跟进：这个项目后续帮我盯一下，有进展就告诉我', '主动跟进回归')
  assert.equal((await getRoutines()).some((routine) => routine.name === '主动跟进回归' && routine.cron === '0 9 * * *'), true)
  await scheduleAndCheck('回归混合日程：半小时后提醒我检查成品。法国首都是哪里？', '混合日程回归', '巴黎。')

  type Receipt = { [K in 'id' | 'name' | 'cron' | 'agentId' | 'conversationId' | 'enabled']: Routine[K] } &
    { runAt: number | null; nextRunAt: number | null; nextRunLocal: string | null }
  const manage = async (conversationId: string, args: Record<string, unknown>) => {
    const command = `回归定时任务管理 ${routineCalls.size + 1}`
    routineCalls.set(command, args)
    await request(`/api/conversations/${conversationId}/messages`, 'POST', { text: command })
    await wait(() => routineResults.has(command))
    return routineResults.get(command)!
  }
  const read = async (conversationId: string) => (JSON.parse(await manage(conversationId, { action: 'list' })) as { routines: Receipt[] }).routines
  const mutate = async (conversationId: string, args: Record<string, unknown>, matches: (receipt: Receipt, routines: Routine[]) => boolean) => {
    const before = received.length
    const response = JSON.parse(await manage(conversationId, args)) as { action: string; routine: Receipt }
    assert.equal(response.action, args.action)
    await wait(() => received.slice(before).some((event) => event.type === 'routines' && matches(response.routine, event.routines)))
    return response.routine
  }
  const primary = 'dm-initial'
  assert.ok((await request<AppState>('/api/state')).team.agents.find((agent) => agent.id === 'initial')?.isPrimary)
  const { agent: worker } = await request<{ agent: Agent }>('/api/team/agents', 'POST', {
    id: 'routine-worker', name: '任务执行 Bot', role: '测试', color: '#fff', personality: '中文响应', provider: 'deepseek',
    autoApproveTools: true, tools: [],
  })
  const workerDm = 'dm-' + worker.id
  assert.ok(!worker.isPrimary && !worker.autonomousMode)
  const createdRoutine = await mutate(workerDm, {
    action: 'create', name: '热更新回归', agentId: worker.name, instruction: '检查日报', cron: '0 9 * * *',
  }, (receipt, list) => list.some((routine) => routine.id === receipt.id && routine.nextRunAt === receipt.nextRunAt))
  assert.equal(createdRoutine.agentId, worker.id)
  assert.equal(createdRoutine.conversationId, workerDm)
  assert.match(createdRoutine.nextRunLocal ?? '', /T09:00$/)
  assert.deepEqual(await read(workerDm), [createdRoutine])
  assert.ok((await read(primary)).some((routine) => routine.id === onceRoutine.id))
  for (const action of ['update', 'delete']) {
    assert.match(await manage(workerDm, { action, id: onceRoutine.id, cron: '0 12 * * *' }), /未找到可管理的任务.*list/)
  }
  assert.match(await manage(workerDm, { action: 'update', name: '热更新', cron: '0 12 * * *' }), /未找到可管理的任务.*list/)
  const renamed = await mutate(workerDm, {
    action: 'update', name: createdRoutine.name, newName: '午间回归', cron: '0 12 * * *',
  }, (receipt, list) => list.some((routine) => routine.id === receipt.id && routine.name === receipt.name && routine.cron === '0 12 * * *'))
  assert.equal(renamed.id, createdRoutine.id)
  assert.equal(renamed.name, '午间回归')
  assert.match(renamed.nextRunLocal ?? '', /T12:00$/)

  const duplicate = await mutate(primary, {
    action: 'create', name: renamed.name, instruction: '检查重复名', delayMinutes: 30, enabled: false,
  }, (receipt, list) => list.some((routine) => routine.id === receipt.id && !routine.enabled))
  assert.equal(duplicate.conversationId, primary)
  assert.equal(duplicate.agentId, 'initial')
  assert.equal(duplicate.nextRunLocal, null)
  assert.match(await manage(primary, { action: 'update', name: renamed.name, enabled: false }), /多个匹配的任务.*list/)
  const localRunAt = localRoutineDate(new Date(Date.now() + 3_600_000))
  const moved = await mutate(primary, {
    action: 'update', id: renamed.id, name: '一次性回归', localRunAt,
  }, (receipt, list) => list.some((routine) => routine.id === receipt.id && routine.runAt === receipt.runAt && !routine.cron))
  assert.equal(moved.name, '一次性回归')
  assert.equal(moved.runAt, new Date(localRunAt).getTime())
  assert.equal(moved.nextRunLocal, localRunAt)

  const route = `/api/routines/${moved.id}`
  const putStart = received.length
  const { routine: paused } = await request<{ routine: Routine }>(route, 'PUT', {
    name: 'HTTP 回归', instruction: '检查新的日报', agentId: worker.id, delayMinutes: 45, enabled: false,
  })
  assert.equal(paused.name, 'HTTP 回归')
  assert.equal(paused.instruction, '检查新的日报')
  assert.equal(paused.enabled, false)
  assert.equal(paused.nextRunAt, undefined)
  assert.ok(paused.runAt && paused.runAt > Date.now() + 40 * 60_000)
  await wait(() => received.slice(putStart).some((event) => event.type === 'routines' &&
    event.routines.some((routine) => routine.id === paused.id && !routine.enabled && routine.name === 'HTTP 回归')))
  const { routine: resumed } = await request<{ routine: Routine }>(route, 'PUT', { enabled: true })
  assert.equal(resumed.nextRunAt, paused.runAt)
  const { routine: locallyScheduled } = await request<{ routine: Routine }>(route, 'PUT', { localRunAt })
  assert.equal(locallyScheduled.nextRunAt, new Date(localRunAt).getTime())
  const { routine: timestamped } = await request<{ routine: Routine }>(route, 'PUT', { runAt: Date.now() + 55 * 60_000 })
  assert.equal(timestamped.nextRunAt, timestamped.runAt)
  assert.notEqual(timestamped.nextRunAt, resumed.nextRunAt)
  for (const body of [{ name: ' ' }, { instruction: 5 }, { agentId: 'unknown' }, { agentId: 'initial' }, { enabled: 'yes' },
    { cron: '0 12 1 * 1' }, { cron: 1 }, { runAt: Date.now() - 1000 }, { delayMinutes: 0 }, { delayMinutes: 1.5 },
    { localRunAt: '2099-02-30T12:00' }, { localRunAt, cron: '0 12 * * *' }, { runAt: null }]) {
    const response = await fetch(`${base}${route}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    assert.equal(response.status, 400, JSON.stringify(body))
    assert.equal(typeof (await response.json() as { error: unknown }).error, 'string')
  }
  assert.deepEqual((await getRoutines()).find((routine) => routine.id === moved.id), timestamped)
  const remove = (conversationId: string, id: string) => mutate(conversationId, { action: 'delete', id },
    (receipt, list) => !list.some((routine) => routine.id === receipt.id))
  await remove(primary, onceRoutine.id)
  await remove(workerDm, moved.id)
  assert.deepEqual(await read(workerDm), [])
  assert.ok((await getRoutines()).some((routine) => routine.id === duplicate.id))

  assert.deepEqual(worker.tools, [])
  assert.equal(worker.autoApproveTools, true)
  const toolsStart = received.length
  await request(`/api/conversations/${workerDm}/messages`, 'POST', { text: '回归平权工具执行' })
  await wait(() => receivedReport(workerDm, '平权工具执行完毕。').length === 1)
  const [recruited, grouped, spawned, file] = teamToolReceipts
  assert.ok(recruited && grouped && spawned)
  const bot = JSON.parse(recruited) as { id: string; name: string; existing: boolean }
  const toolGroup = JSON.parse(grouped) as { id: string; name: string }
  assert.deepEqual([bot.name, bot.existing, toolGroup.name], ['协作验收 Bot', false, '协作验收群'])
  assert.deepEqual(JSON.parse(spawned), [{ title: '独立核对', conclusion: '子任务已核对。' }])
  assert.equal(file, '1\t工作目录外的验收文件')
  const afterTools = await request<AppState>('/api/state')
  assert.ok(afterTools.team.agents.some((agent) => agent.id === bot.id))
  assert.ok(received.slice(toolsStart).some((event) => event.type === 'conversation:upsert' && event.conversation.id === toolGroup.id))
  const clearAndDeleteStart = received.length
  await request(`${groupRoute}/clear`, 'POST')
  await request(groupRoute, 'DELETE')
  await wait(() => received.slice(clearAndDeleteStart).some((event) => event.type === 'conversation:delete' && event.conversationId === group.id))
  assert.ok(received.slice(clearAndDeleteStart).some((event) => event.type === 'conversation:upsert' &&
    event.conversation.id === group.id && event.conversation.messages.length === 0))
  assert.ok(!received.slice(clearAndDeleteStart).some((event) => event.type === 'team'))
})
