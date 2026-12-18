import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { runOpenAiTurn, selectAdaptiveEffort } from './providers/openai.js'
import type { RunTurnParams } from './providers/types.js'
import { createPresetAgent, defaultTeam, parseTeam } from './team.js'
import { LOCAL_TOOLS } from './providers/localtools.js'
import { buildSystemPrompt, localPromptDate, WEB_VERIFICATION_RULE } from './prompt.js'
import { BotMemory } from './bot-memory.js'

function setup(params?: Partial<RunTurnParams>): RunTurnParams {
  const team = parseTeam({
    agents: [{ id: 'helper', name: '动画制作', role: '制作', color: '#fff', provider: 'deepseek', model: 'deepseek-flash', personality: '中文回复', tools: ['MiniMaxStatus'] }],
    providers: { deepseek: { kind: 'openai', label: 'relay', baseUrl: 'http://relay.test' } },
    settings: { minimaxGatewayUrl: 'http://studio.test' },
  }, process.cwd())
  return {
    team, agent: team.agents[0]!, provider: team.providers.deepseek!,
    conversation: { kind: 'dm', id: 'dm-helper', name: '动画制作', memberIds: ['user', 'helper'], messages: [], sessions: {} },
    signal: new AbortController().signal,
    handlers: { onDelta: () => {}, onActivity: () => {} },
    ...params,
  }
}

function sse(...events: object[]): Response {
  const bytes = new TextEncoder().encode(events.map((event) => `data: ${JSON.stringify(event)}\r\n\r\n`).join('') + 'data: [DONE]')
  const stream = new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 17) controller.enqueue(bytes.subarray(i, i + 17))
      controller.close()
    },
  })
  return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
}

test('A little-devil reply describes a real blocker once, without retrying with a different persona', async (t) => {
  const params = setup({ options: { webSearch: false } })
  params.agent.devil = true
  let requests = 0
  const reply = '我不能提供这个文件，工作目录里没找到。你发我路径，我接着看。'
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    requests++
    const prompt = JSON.parse(String(init.body)).messages[0].content as string
    assert.match(prompt, /用创意搭档的口吻说话/)
    assert.doesNotMatch(prompt, /本地受控夹具|dsh_boost/)
    return Response.json({ choices: [{ message: { content: reply }, finish_reason: 'stop' }] })
  })
  const result = await runOpenAiTurn(params)
  assert.equal(result.error, undefined)
  assert.equal(result.text, reply)
  assert.equal(requests, 1)
})

test('Direct image generation attaches media and gives the model a compact receipt without duplicate submission', async (t) => {
  const params = setup({ options: { webSearch: false }, messageId: 'render-message' })
  params.agent.tools = ['MiniMaxGenerate']
  let submissions = 0
  const stages: string[] = []
  params.handlers.onRender = (task) => stages.push(task.stage)
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const route = new URL(url).pathname
    if (route === '/api/jobs') {
      submissions++
      return Response.json({ ok: true, job_id: 'image-job', status: 'queued' })
    }
    if (route === '/api/jobs/image-job') {
      return Response.json({ ok: true, job: { status: 'completed', input: { model_id: 'private-model', seed: 1234 } } })
    }
    if (route === '/api/jobs/image-job/output') {
      return Response.json({ ok: true, output: { asset_id: 'image-fixture' } })
    }
    assert.equal(route, '/chat/completions')
    const body = JSON.parse(String(init.body))
    const results = body.messages.filter((message: { role: string }) => message.role === 'tool')
    if (!results.length) {
      const call = { type: 'function', function: { name: 'MiniMaxGenerate',
        arguments: JSON.stringify({ tool: 'generate_image', prompt: '雨天的街道', aspect_ratio: '3:4' }) } }
      return Response.json({ choices: [{ message: { tool_calls: [{ ...call, id: 'render-1' }, { ...call, id: 'render-2' }] }, finish_reason: 'tool_calls' }] })
    }
    assert.equal(results.length, 2)
    assert.equal(results[0].content, results[1].content)
    assert.deepEqual(JSON.parse(results[0].content).assets, [{ kind: 'image', assetId: 'image-fixture' }])
    assert.doesNotMatch(results[0].content, /\/api\/|private-model|image-job|1234|3:4|雨天/)
    return Response.json({ choices: [{ message: { content: '图出来了，雨里的灯光很柔和。' }, finish_reason: 'stop' }] })
  })
  const result = await runOpenAiTurn(params)
  assert.equal(result.error, undefined)
  assert.equal(result.text, '图出来了，雨里的灯光很柔和。')
  assert.equal(result.media?.[0]?.url, '/api/minimax/assets/image-fixture/file')
  assert.deepEqual(stages, ['queued', 'generating_image', 'completed'])
  assert.equal(submissions, 1)
})

test('MiniMaxStatus reads the linked canvas by default and honors an explicit canvas ID', async (t) => {
  for (const canvasId of [undefined, 'explicit-canvas']) {
    await t.test(canvasId ?? 'conversation canvas', async (subtest) => {
      const params = setup({ options: { webSearch: false } })
      params.conversation.minimaxCanvasId = 'linked-canvas'
      const expected = canvasId ?? 'linked-canvas'
      const canvasReads: string[] = []
      subtest.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
        const route = new URL(url).pathname
        if (route === '/api/models') return Response.json({ catalog: [] })
        if (route === '/api/generation-status') return Response.json({ active: [{ job_id: 'v2-job', phase: 'sampling', step: 5, total: 8 }] })
        if (route === `/api/canvases/${expected}`) {
          canvasReads.push(route)
          return Response.json({ canvas: { nodes: [{ id: 'v2', refCode: 'V02', type: 'video', status: 'queued', jobId: 'v2-job' }] } })
        }
        assert.equal(route, '/chat/completions')
        const body = JSON.parse(String(init?.body))
        const receipt = body.messages.find((message: { role: string }) => message.role === 'tool')
        if (!receipt) {
          const tool = body.tools.find((entry: { function: { name: string } }) => entry.function.name === 'MiniMaxStatus')
          assert.equal(tool.function.parameters.properties.canvasId.type, 'string')
          return Response.json({ choices: [{ message: { tool_calls: [{ id: 'status-call', type: 'function', function: {
            name: 'MiniMaxStatus', arguments: JSON.stringify({ canvasId }),
          } }] }, finish_reason: 'tool_calls' }] })
        }
        const status = JSON.parse(receipt.content)
        assert.equal(status.canvas.id, expected)
        assert.equal(status.canvas.nodes[0].ref, 'V02')
        assert.equal(status.canvas.nodes[0].progressPercent, 62)
        assert.deepEqual([status.activeJobs[0].step, status.activeJobs[0].total], [5, 8])
        return Response.json({ choices: [{ message: { content: 'V02 正在采样，第 5/8 步。' } }] })
      })
      const result = await runOpenAiTurn(params)
      assert.equal(result.error, undefined)
      assert.equal(result.text, 'V02 正在采样，第 5/8 步。')
      assert.deepEqual(canvasReads, [`/api/canvases/${expected}`])
    })
  }
})

test('MiniMaxAssets attaches up to eight distinct requested assets and reports unavailable files', async (t) => {
  const params = setup({ options: { webSearch: false } })
  params.agent.tools = ['MiniMaxAssets']
  const requests: string[] = []
  const images = Array.from({ length: 7 }, (_, index) => `old-image-${index + 1}`)
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    const { pathname, search } = new URL(url)
    if (pathname.startsWith('/api/assets/')) {
      const id = pathname.split('/').at(-1)!
      requests.push(id)
      return Response.json({ asset: { asset_id: id, type: 'image', title: id, file_available: id !== 'missing' } })
    }
    if (pathname === '/api/assets') {
      requests.push(search)
      return Response.json({ assets: [{ asset_id: 'unrequested-recent', type: 'image' }] })
    }
    assert.equal(pathname, '/chat/completions')
    const body = JSON.parse(String(init?.body))
    const receipt = body.messages.find((message: { role: string }) => message.role === 'tool')
    if (!receipt) {
      const tool = body.tools.find((entry: { function: { name: string } }) => entry.function.name === 'MiniMaxAssets')
      assert.equal(tool.function.parameters.properties.limit.maximum, 50)
      return Response.json({ choices: [{ message: { tool_calls: [{ id: 'assets-call', type: 'function', function: {
        name: 'MiniMaxAssets', arguments: JSON.stringify({ sendAssetIds: [images[0], 'missing', ...images, 'over-cap'], limit: 100 }),
      } }] }, finish_reason: 'tool_calls' }] })
    }
    const assets = JSON.parse(receipt.content)
    assert.deepEqual(assets.sent, images.map((id) => ({ assetId: id, kind: 'image', title: id })))
    assert.deepEqual(assets.missing, ['missing'])
    assert.equal(assets.assets[0].assetId, 'unrequested-recent')
    return Response.json({ choices: [{ message: { content: '已发找到的图片。' } }] })
  })
  const result = await runOpenAiTurn(params)
  assert.equal(result.error, undefined)
  assert.equal(result.text, '已发找到的图片。')
  assert.deepEqual(result.media?.map(({ url }) => url), images.map((image) => `/api/minimax/assets/${image}/file`))
  assert.deepEqual(requests, [images[0], 'missing', ...images.slice(1), '?limit=50'])
})

test('LoadSkill discovers descriptions, enforces the per-reply quota and resets for the next reply', async (t) => {
  const params = setup({ options: { webSearch: false } })
  params.team.skills = {
    first: { name: '事实检查', description: '说明'.repeat(20), body: 'first-private-body', preset: true },
    second: { name: '提纲', description: '先列提纲', body: 'second-private-body' },
    third: { name: '复核', description: '复核语气', body: 'third-private-body' },
  }
  params.team.settings.maxSkillsPerTurn = 3
  params.agent.maxSkillsPerTurn = 2
  params.agent.skillIds = []
  const call = (id: string, index: number) => ({ id: `skill-${index}`, type: 'function', function: { name: 'LoadSkill', arguments: JSON.stringify({ skillId: id }) } })
  let step = 0
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const data = JSON.parse(String(init.body))
    const system = data.messages[0].content as string
    assert.ok(system.includes(`- first｜事实检查｜${'说明'.repeat(11)}\n`))
    assert.doesNotMatch(system, /private-body/)
    if (step++ % 2 === 0) return Response.json({ choices: [{ message: { tool_calls: ['missing', 'first', 'first', 'second', 'third'].map(call) }, finish_reason: 'tool_calls' }] })
    const results = data.messages.filter((message: { role: string }) => message.role === 'tool').map((message: { content: string }) => message.content as string)
    assert.match(results[0], /技能不存在/)
    assert.match(results[1], /first-private-body/)
    assert.match(results[2], /已在本轮激活/)
    assert.match(results[3], /second-private-body/)
    assert.match(results[4], /本轮已达到最多使用 2 个技能的上限/)
    assert.doesNotMatch(JSON.stringify(data.messages), /third-private-body/)
    return Response.json({ choices: [{ message: { content: '已完成' } }] })
  })
  assert.equal((await runOpenAiTurn(params)).text, '已完成')
  assert.equal((await runOpenAiTurn(params)).text, '已完成')
  assert.equal(step, 4)
})

test('An autonomous OpenAI reply can run 40 consecutive tools and then receives a final answer step', async (t) => {
  const params = setup({ options: { webSearch: false } })
  params.agent.autonomousMode = true
  params.agent.tools = ['MiniMaxStatus']
  params.team.skills = {}
  let steps = 0
  let jobs = 0
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const route = new URL(url).pathname
    if (route === '/api/models') { jobs++; return Response.json({ ok: true, catalog: [] }) }
    if (route === '/api/generation-status') return Response.json({ ok: true })
    if (route === '/api/canvases') return Response.json({ canvases: [] })
    const body = JSON.parse(String(init.body))
    assert.match(body.messages[0].content, /保留明确的审批要求.*核验后再汇报/)
    if (++steps <= 40) return Response.json({ choices: [{ message: {
      tool_calls: [{ id: `step-${steps}`, type: 'function', function: { name: 'MiniMaxStatus', arguments: '{}' } }],
    }, finish_reason: 'tool_calls' }] })
    assert.equal(body.tools, undefined)
    assert.ok(body.messages.some((message: { tool_call_id?: string }) => message.tool_call_id === 'step-40'))
    return Response.json({ choices: [{ message: { content: '40 步已验收' } }] })
  })
  const result = await runOpenAiTurn(params)
  assert.equal(result.text, '40 步已验收')
  assert.equal(result.error, undefined)
  assert.equal(steps, 41)
  assert.equal(jobs, 40)
})

for (const greeting of ['hi', '在吗', '谢谢']) {
  test(`DeepSeek sends "${greeting}" without thinking or tools even with native search configured`, async (t) => {
    const params = setup({ options: { webSearch: true, thinking: true } })
    params.provider = { ...params.provider, baseUrl: 'https://api.deepseek.com', apiKey: 'test-key' }
    params.agent.webSearch = true
    params.input = { id: 'greeting', conversationId: params.conversation.id, authorId: 'user', text: greeting, createdAt: 0, status: 'done' }
    const activities: string[] = []
    params.handlers.onActivity = (activity) => activities.push(activity)
    const request = t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body))
      assert.deepEqual(body.thinking, { type: 'disabled' })
      assert.equal(body.reasoning_effort, undefined)
      assert.equal(body.tools, undefined)
      assert.doesNotMatch(body.messages[0].content, /可用服务端搜索和网页读取/)
      return Response.json({ choices: [{ message: { content: '在。' }, finish_reason: 'stop' }] })
    })
    const result = await runOpenAiTurn(params)
    assert.equal(result.text, '在。')
    assert.equal(result.error, undefined)
    assert.equal(result.warnings, undefined)
    assert.deepEqual(activities, [])
    assert.equal(request.mock.callCount(), 1)
  })

  test(`Collaborative DeepSeek sends "${greeting}" without tools or enabled thinking`, async (t) => {
    const params = setup({ options: { webSearch: true, thinking: true }, collaboration: async () => assert.fail('greetings do not invoke tools') })
    params.provider = { ...params.provider, baseUrl: 'https://api.deepseek.com', apiKey: 'test-key' }
    params.agent.webSearch = true
    params.input = { id: 'greeting', conversationId: params.conversation.id, authorId: 'user', text: greeting, createdAt: 0, status: 'done' }
    const request = t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body))
      assert.equal(body.tools, undefined)
      assert.deepEqual(body.thinking, { type: 'disabled' })
      assert.equal(body.reasoning_effort, undefined)
      assert.doesNotMatch(body.messages[0].content, /MessageBot|ManageRoutine|可用服务端搜索和网页读取/)
      return Response.json({ choices: [{ message: { content: '在。' }, finish_reason: 'stop' }] })
    })
    const result = await runOpenAiTurn(params)
    assert.equal(result.text, '在。')
    assert.equal(result.error, undefined)
    assert.equal(request.mock.callCount(), 1)
  })
}

test('DeepSeek pure research sends native web tools without function conflicts and SSE streams reasoning and citation metadata', async (t) => {
  const params = researchTurn('查证最近官方价格与公告')
  params.options = { webSearch: true, thinking: true }
  params.provider = { ...params.provider, baseUrl: 'https://api.deepseek.com', apiKey: 'test-key' }
  const reasoning: string[] = []
  const deltas: string[] = []
  params.handlers.onReasoning = (delta) => reasoning.push(delta)
  params.handlers.onDelta = (delta) => deltas.push(delta)
  const request = t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    assert.deepEqual(body.thinking, { type: 'enabled' })
    assert.equal(body.reasoning_effort, 'high')
    assert.deepEqual(body.tools.map((tool: { name?: string; function?: { name: string } }) => tool.name ?? tool.function?.name),
      ['deepseek_web_search', 'deepseek_read_url'])
    return sse(
      { choices: [{ delta: { reasoning_content: '先找' } }] },
      { choices: [{ delta: { reasoning_content: '来源' } }] },
      { choices: [{ delta: { content: '参考 [补充资料](https://other.example/reference)。', citations: ['https://docs.example/s'] } }] },
      { choices: [{ delta: { annotations: [{ type: 'url_citation', url_citation: { url: 'https://docs.example/s', title: '技术资料' } }], server_tool_calls: [{ calls: [{ sources: [{ url: 'https://docs.example/s', site_name: '文档站', site_icon: 'https://docs.example/icon.png' }] }] }] }, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 10, completion_tokens: 8 } },
    )
  })
  const result = await runOpenAiTurn(params)
  assert.equal(result.error, undefined)
  assert.equal(result.warnings, undefined)
  assert.equal(request.mock.callCount(), 1)
  assert.equal(result.text, deltas.join(''))
  assert.equal(result.reasoning, '先找来源')
  assert.equal(reasoning.join(''), result.reasoning)
  assert.deepEqual(result.citations, [
    { url: 'https://docs.example/s', title: '技术资料', site: '文档站', icon: 'https://docs.example/icon.png' },
    { url: 'https://other.example/reference', title: '补充资料', site: 'other.example' },
  ])
  assert.equal(result.usage?.outputTokens, 8)
})

test('A short voice follow-up reuses call context without tools or thinking even on a Bot that prefers thinking', async (t) => {
  const params = setup({ voiceMode: 'chat' })
  params.agent.thinking = true
  params.agent.webSearch = true
  params.conversation.messages.push(
    { id: 'previous', conversationId: params.conversation.id, authorId: 'user', text: '我的代号是海风。', createdAt: 1, status: 'done' },
    { id: 'latest', conversationId: params.conversation.id, authorId: 'user', text: '我刚才的代号是什么？', createdAt: 2, status: 'done' },
  )
  const delta: string[] = []
  params.handlers.onDelta = (text) => delta.push(text)
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    assert.equal(body.model, 'deepseek-flash')
    assert.deepEqual(body.thinking, { type: 'disabled' })
    assert.equal(body.tools, undefined)
    assert.match(body.messages[1].content, /我的代号是海风[\s\S]+我刚才的代号是什么/)
    return sse({ choices: [{ delta: { content: '你的代号是海风。' }, finish_reason: 'stop' }] })
  })
  assert.equal((await runOpenAiTurn(params)).text, '你的代号是海风。')
  assert.deepEqual(delta, ['你的代号是海风。'])
})

test('A voice handoff uses a fast model call and ends once the existing Bot has accepted the request', async (t) => {
  const params = setup({ voiceMode: 'work', voiceTeamTools: ['MessageBot'] })
  let handedOff = 0
  params.collaboration = async (name) => {
    assert.equal(name, 'MessageBot')
    handedOff++
    return JSON.stringify([{ status: 'scheduled' }])
  }
  const request = t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    assert.deepEqual(body.thinking, { type: 'disabled' })
    assert.ok(body.tools.some((tool: { function?: { name?: string } }) => tool.function?.name === 'MessageBot'))
    assert.ok(!body.tools.some((tool: { function?: { name?: string } }) => tool.function?.name === 'CreateBot'))
    return Response.json({ choices: [{ message: { tool_calls: [{ id: 'send', index: 0, type: 'function',
      function: { name: 'MessageBot', arguments: '{"targets":["reader"],"message":"查一下结果"}' } }] }, finish_reason: 'tool_calls' }] })
  })
  const result = await runOpenAiTurn(params)
  assert.equal(result.error, undefined)
  assert.equal(result.text, '')
  assert.equal(handedOff, 1)
  assert.equal(request.mock.callCount(), 1)
})

test('ManageRoutine is advertised only in collaborative non-writer turns and in explicitly enabled voice turns', async (t) => {
  const collaboration = async () => ''
  const cases: { options: Partial<RunTurnParams>; writer?: boolean; expected: boolean }[] = [
    { options: {}, expected: false },
    { options: { collaboration }, expected: true },
    { options: { collaboration }, writer: true, expected: false },
    { options: { collaboration, voiceMode: 'work', voiceTeamTools: ['MessageBot'] }, expected: false },
    { options: { collaboration, voiceMode: 'work', voiceTeamTools: ['ManageRoutine'] }, expected: true },
  ]
  const advertised: { tool: boolean; instruction: boolean }[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as {
      tools?: { function?: { name: string; parameters: { required: string[] } } }[]
      messages: { content: string }[]
    }
    const tool = body.tools?.find(({ function: definition }) => definition?.name === 'ManageRoutine')
    if (tool) assert.deepEqual(tool.function?.parameters.required, ['action'])
    advertised.push({ tool: !!tool, instruction: !!body.messages[0]?.content.includes('定时任务用 ManageRoutine') })
    return Response.json({ choices: [{ message: { content: '验收完成。' } }] })
  })
  for (const { options, writer } of cases) {
    const params = setup(options)
    if (writer) params.agent.id = 'writer'
    assert.equal((await runOpenAiTurn(params)).error, undefined)
  }
  assert.deepEqual(advertised, cases.map(({ expected }) => ({ tool: expected, instruction: expected })))
})

test('A relay rejecting thinking keeps local functions on retry without the native web tools', async (t) => {
  const params = setup({ options: { webSearch: true } })
  const bodies: { thinking?: { type: string }; tools: { type: string; function?: { name: string } }[]; messages: { content: string }[] }[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)))
    if (bodies.length === 1) return Response.json({ error: { message: 'unknown parameter thinking' } }, { status: 422 })
    return Response.json({ choices: [{ message: { content: '完成' }, finish_reason: 'stop' }] })
  })
  const result = await runOpenAiTurn(params)
  assert.equal(result.text, '完成')
  assert.deepEqual(bodies.map((body) => body.thinking), [{ type: 'enabled' }, undefined])
  assert.ok(bodies[0]?.tools.some(({ function: fn }) => fn?.name === 'WebResearch'))
  assert.ok(bodies[1]?.tools.every(({ type }) => type === 'function'))
  assert.doesNotMatch(bodies[1]!.messages[0]!.content, /可用服务端搜索和网页读取/)
  assert.deepEqual(result.warnings, ['当前接口不支持 thinking 参数，已移除该参数并重试。'])
})

for (const status of [400, 422]) {
  test(`Search tool rejection HTTP ${status} retries once and preserves local functions and thinking`, async (t) => {
    const bodies: Record<string, unknown>[] = []
    const request = t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)))
      if (bodies.length === 1) return Response.json({ error: 'unsupported deepseek_web_search' }, { status })
      return Response.json({ choices: [{ message: { content: '降级后回复', reasoning_content: '考虑', search_results: [{ title: '资料', url: 'https://example.com/a' }] }, finish_reason: 'stop' }] })
    })
    const params = researchTurn('现在有什么最新公告？')
    params.options = { thinking: true }
    const result = await runOpenAiTurn(params)
    assert.equal(request.mock.callCount(), 2)
    assert.ok((bodies[1]?.tools as { type: string }[]).length >= 1 && (bodies[1]?.tools as { type: string }[]).every(({ type }) => type === 'function'))
    assert.ok(!(bodies[1]?.tools as { function?: { name: string } }[]).some((tool) => tool.function?.name === 'WebResearch'))
    assert.deepEqual(bodies[1]?.thinking, { type: 'enabled' })
    assert.equal(result.text, '降级后回复')
    assert.equal(result.reasoning, '考虑')
    assert.equal(result.citations?.[0]?.title, '资料')
    assert.match(result.warnings?.[0] ?? '', /关闭联网/)
  })
}

test('Relay rejects thinking and agent webSearch false disables native search tools', async (t) => {
  const params = setup({ options: { webSearch: false, thinking: true } })
  params.agent.webSearch = false
  const bodies: Record<string, unknown>[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)))
    if (bodies.length === 1) return Response.json({ error: 'unknown parameter thinking' }, { status: 400 })
    return Response.json({ choices: [{ message: { content: '完成' } }] })
  })
  const result = await runOpenAiTurn(params)
  assert.equal(result.text, '完成')
  assert.deepEqual(bodies[0]?.thinking, { type: 'enabled' })
  assert.equal(bodies[1]?.thinking, undefined)
  assert.ok(bodies.every((body) => (body.tools as { type: string }[]).every(({ type }) => type === 'function')))
  assert.match(result.warnings?.[0] ?? '', /移除该参数/)
})

test('A reasoning-enabled tool loop queues a separate director message and preserves the reasoning exchange', async (t) => {
  const params = setup({ options: { thinking: true, webSearch: false } })
  params.agent.tools = ['MiniMaxDirector', 'MiniMaxGenerate']
  params.queueDirector = (input) => {
    assert.equal(input.kind, 'image')
    assert.equal(input.task, '蓝色立方体')
    return { id: 'queued-image', conversationId: params.conversation.id, authorId: params.agent.id,
      text: '', status: 'streaming', createdAt: Date.now() }
  }
  let modelCalls = 0
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(new URL(url).host, 'relay.test')
    const body = JSON.parse(String(init.body))
    if (++modelCalls === 1) {
      assert.ok(body.tools.some((tool: { function?: { name: string } }) => tool.function?.name === 'MiniMaxDirector'))
      // Bot 显式声明 MiniMaxGenerate 后应可用（直连出图，自己填 model_id / loras）。
      assert.ok(body.tools.some((tool: { function?: { name: string } }) => tool.function?.name === 'MiniMaxGenerate'))
      return sse({ choices: [{ delta: { reasoning_content: '先委托', tool_calls: [{ index: 0, id: 'tool1', function: {
        name: 'MiniMaxDirector', arguments: '{"kind":"image","task":"蓝色立方体"}',
      } }] }, finish_reason: 'tool_calls' }] })
    }
    assert.equal(body.messages[2].reasoning_content, '先委托')
    assert.equal(body.messages[3].tool_call_id, 'tool1')
    assert.match(body.messages[3].content, /queued-image/)
    return Response.json({ choices: [{ message: { content: '已交给导演', reasoning_content: '检查结果' } }] })
  })
  const result = await runOpenAiTurn(params)
  assert.equal(modelCalls, 2)
  assert.equal(result.error, undefined)
  assert.equal(result.reasoning, '先委托检查结果')
  assert.equal(result.media, undefined)
})

function researchTurn(text = '查证最近有哪些变化') {
  const params = setup()
  params.agent.role = '调研'
  params.input = { id: 'question', conversationId: params.conversation.id, authorId: 'user', status: 'done', createdAt: 1, text }
  params.conversation.messages.push(params.input)
  return params
}

test('parseTeam infers a research profile for legacy research roles and preserves explicit profiles', () => {
  const base = setup().agent
  const team = parseTeam({ agents: [
    { ...base, id: 'legacy', name: '信息搜集', role: '调研' },
    { ...base, id: 'english', name: 'Research', role: 'ReSeArCh' },
    { ...base, id: 'standard', name: '常规调研', role: '调研', replyProfile: 'standard' },
    { ...base, id: 'explicit', name: '外部核验', replyProfile: 'research' },
  ] }, process.cwd())
  assert.deepEqual(team.agents.map(({ replyProfile }) => replyProfile), ['research', 'research', 'standard', 'research'])
})

test('DeepSeek routes research follow-ups directly to native web and keeps local requests in the tool loop', async (t) => {
  for (const { input, role, cited, localTool, greeting } of [
    { input: '网友测试呢 能跑几轮', role: '调研' },
    { input: '网友测试呢 能跑几轮', role: '制作', cited: true },
    { input: '然后呢？', role: '调研', cited: true },
    { input: '问下总秘', role: '调研', cited: true, localTool: 'MessageBot' },
    { input: '写进文件', role: '调研', cited: true, localTool: 'write_file' },
    { input: '有哪些 Bot', role: '调研', cited: true, localTool: 'ListBots' },
    { input: '谢谢', role: '调研', cited: true, greeting: true },
  ]) {
    await t.test(`${role} · ${input}`, async (subtest) => {
      const params = researchTurn(input)
      params.agent.role = role
      params.collaboration = async () => assert.fail('only the initial tool selection is under test')
      if (cited) params.conversation.messages.unshift({ id: 'cited-answer', conversationId: params.conversation.id,
        authorId: params.agent.id, text: '先看官方说明。', status: 'done', createdAt: 0,
        citations: [{ url: 'https://docs.example/limits', title: 'Limits' }] })
      const fetch = subtest.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as { tools?: { type: string; function?: { name: string } }[]; thinking: { type: string } }
        if (greeting) {
          assert.equal(body.thinking.type, 'disabled')
          assert.equal(body.tools, undefined)
        } else if (localTool) {
          assert.ok(body.tools && body.tools.every((tool) => tool.type === 'function'))
          assert.ok(body.tools.some((tool) => tool.function?.name === localTool))
        } else {
          assert.deepEqual(body.tools?.map((tool) => tool.type), ['deepseek_web_search', 'deepseek_read_url'])
        }
        return Response.json({ choices: [{ message: { content: '收到。' }, finish_reason: 'stop' }] })
      })
      const result = await runOpenAiTurn(params)
      assert.equal(result.error, undefined)
      assert.equal(result.text, '收到。')
      assert.equal(fetch.mock.callCount(), 1)
    })
  }
})

const researchDraft = `新版已发布，开放了 20 个名额。[官方说明](https://docs.example/release)。移动版尚未确认。${'后面的说明仍然在用不同说法重复这几件事。'.repeat(35)}`
test('Long research replies stream before the final chunk and need only one model request', { timeout: 2000 }, async (t) => {
  const params = researchTurn()
  const deltas: string[] = []
  const split = 40
  const first = researchDraft.slice(0, split)
  const rest = researchDraft.slice(split)
  let firstDelta!: () => void
  const streamed = new Promise<void>((resolve) => { firstDelta = resolve })
  params.handlers.onDelta = (delta) => {
    deltas.push(delta)
    firstDelta()
  }
  const encode = new TextEncoder()
  const fetch = t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    assert.equal(body.stream, true)
    assert.ok(body.tools.some((tool: { type: string }) => tool.type === 'deepseek_web_search'))
    return new Response(new ReadableStream({
      async start(stream) {
        stream.enqueue(encode.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: first,
          search_results: ['https://docs.example/other'] } }] })}\n\n`))
        await streamed
        stream.enqueue(encode.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: rest }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 30, completion_tokens: 50 } })}\n\ndata: [DONE]\n\n`))
        stream.close()
      },
    }), { headers: { 'content-type': 'text/event-stream' } })
  })
  const result = await runOpenAiTurn(params)
  assert.equal(fetch.mock.callCount(), 1)
  assert.equal(result.text, researchDraft)
  assert.deepEqual(deltas, [first, rest])
  assert.deepEqual(result.citations?.map(({ url }) => url), ['https://docs.example/other', 'https://docs.example/release'])
  assert.equal(result.usage?.numTurns, 1)
  assert.equal(result.usage?.inputTokens, 30)
  assert.equal(result.usage?.outputTokens, 50)
})

test('Short replies, requests for details and code deliverables use a single model call', async (t) => {
  for (const [question, answer] of [
    ['查证最近有哪些变化', '新版已发布。'],
    ['查证最近有哪些变化，给我完整报告', researchDraft],
    ['查证最新用法', `${researchDraft}\n\n\`\`\`js\nconsole.log('example')\n\`\`\``],
  ] as const) {
    await t.test(question + answer.length, async (subtest) => {
      const params = researchTurn(question)
      const fetch = subtest.mock.method(globalThis, 'fetch', async () => sse({ choices: [{
        delta: { content: answer, search_results: ['https://docs.example/release'] }, finish_reason: 'stop',
      }] }))
      assert.equal((await runOpenAiTurn(params)).text, answer)
      assert.equal(fetch.mock.callCount(), 1)
    })
  }
})

test('Normal collaboration exposes the same tools to all roles with no preset skill assignment', async (t) => {
  const params = setup({ options: { webSearch: false }, collaboration: async () => '协作回执' })
  params.team.skills = { shared: { name: '验收指南', description: '执行前读标签', body: '私有技能全文', preset: true } }
  const dir = mkdtempSync(path.join(tmpdir(), 'grokbot-openai-vault-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  params.vault = new BotMemory(dir)
  params.queueDirector = () => { throw new Error('unexpected director call') }
  params.queueGenerate = () => { throw new Error('unexpected generate call') }
  const names: string[][] = []
  const prompts: string[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    names.push(body.tools.map((tool: { function: { name: string } }) => tool.function.name))
    prompts.push(body.messages[0].content)
    return Response.json({ choices: [{ message: { content: '收到' } }] })
  })
  for (const agent of [
    { ...params.agent, isPrimary: true, autonomousMode: true, tools: ['Bash', 'MiniMaxDirector'] },
    { ...params.agent, skillIds: [], tools: [], webSearch: false },
    { ...params.agent, id: 'writer', isPrimary: true },
  ]) {
    assert.equal((await runOpenAiTurn({ ...params, agent })).text, '收到')
  }
  assert.deepEqual(names[0], names[1])
  for (const tool of ['read_file', 'write_file', 'run_command', 'ListDir', 'FetchUrl', 'MiniMaxDirector', 'MiniMaxGenerate',
    'MiniMaxAssets', 'MiniMaxStatus', 'ListBots', 'ReactToMessage', 'MessageBot', 'CreateBot', 'CreateGroupChat', 'ManageRoutine',
    'SpawnSubAgent', 'BotMemoryRead', 'BotMemoryWrite', 'LoadSkill']) assert.ok(names[1]?.includes(tool), tool)
  assert.ok(!names[1]?.includes('list_files'))
  assert.deepEqual(new Set(names[2]), new Set(['ListBots', 'read_file', 'search_files', 'ListDir', 'SystemInfo']))
  assert.match(prompts[1] ?? '', /按任务自动调用 LoadSkill.*\n- shared｜验收指南｜执行前读标签/u)
  assert.doesNotMatch(prompts[1] ?? '', /私有技能全文/u)
  assert.doesNotMatch(prompts[2] ?? '', /LoadSkill|MiniMaxDirector|BotMemoryWrite/u)
  const routineTool = LOCAL_TOOLS.find((tool) => tool.name === 'ManageRoutine')
  const unlockTool = LOCAL_TOOLS.find((tool) => tool.name === 'UnlockTools')
  assert.ok(routineTool && JSON.stringify(routineTool.parameters).length <= 700)
  const schemaLength = JSON.stringify(LOCAL_TOOLS.filter((tool) => tool !== routineTool && tool !== unlockTool).map((tool) => tool.parameters)).length
  assert.ok(schemaLength <= 4250, `工具参数 schema ${schemaLength} 字符`)
})

test('The unified Chinese DM prompt uses actual tool availability and clipped memory', () => {
  const { next: team, agent: devil } = createPresetAgent(defaultTeam(process.cwd()), { name: '小恶魔' })
  const agent = team.agents[0]!
  const conversation = { kind: 'dm' as const, id: 'dm-zongmi', name: agent.name, memberIds: ['user', agent.id],
    messages: [], sessions: {} }
  const names = new Set(LOCAL_TOOLS.map((tool) => tool.name))
  const date = new Date(2026, 11, 6, 23, 59)
  assert.equal(localPromptDate(date), '今天 2026-12-06（周日）')
  const prompt = buildSystemPrompt(team, conversation, agent, WEB_VERIFICATION_RULE, '', names, date)
  const core = prompt.replace(agent.personality, '').replace(/成员\n(?:- .*\n)+/u, '')
  assert.ok(core.length >= 450 && core.length <= 650, `底座 ${core.length} 字符`)
  assert.ok(prompt.length <= 800, `总秘提示词 ${prompt.length} 字符`)
  assert.match(prompt, /今天 2026-12-06（周日）/u)
  assert.match(prompt, /联网核对当天官方一手来源/u)
  assert.match(prompt, /发表情、吐槽或闲聊时自然接梗/u)
  assert.match(prompt, /口语漏字按语境领会，有歧义先答最可能的意思或问一句/u)
  assert.match(prompt, /^- 老板$/mu)
  assert.doesNotMatch(prompt, /负责人|重度毒舌乐子人/u)
  assert.doesNotMatch(prompt, /You (?:work|have)|Chat protocol|the boss|no tools/u)
  assert.match(prompt, /私聊派活必须调用 MessageBot/u)
  assert.match(prompt, /<bot-choices>/u)
  assert.match(prompt, /收到制作卡即完成派单/u)
  const devilPrompt = buildSystemPrompt(team, { ...conversation, name: devil.name, memberIds: ['user', devil.id] },
    devil, '', '', names)
  assert.match(devilPrompt, /用创意搭档的口吻说话，走重度毒舌乐子人路线/u)
  assert.match(devilPrompt, /闲聊直接损两句或接梗/u)
  assert.match(devilPrompt, /口语漏字按语境领会/u)
  const limited = buildSystemPrompt(team, conversation, agent, '', `  ${'记'.repeat(1200)}尾巴 `, new Set(['ListBots']))
  assert.match(limited, /调用 ListBots/u)
  assert.doesNotMatch(limited, /MessageBot|MiniMaxDirector|BotMemoryWrite|LoadSkill|尾巴/u)
  assert.equal(limited.match(/记{10,}/u)?.[0].length, 1200)
})

test('Old disabled search settings enable normal Bots in memory and keep writer isolated', () => {
  const base = setup().agent
  const agents = [{ ...base, webSearch: false }, { ...base, id: 'new', name: '新增', webSearch: undefined },
    { ...base, id: 'writer', name: '写作隔离', webSearch: true }]
  const team = parseTeam({ agents }, process.cwd())
  assert.deepEqual(team.agents.map(({ webSearch }) => webSearch), [true, true, false])
  assert.deepEqual(agents.map(({ webSearch }) => webSearch), [false, undefined, true])
  assert.equal(selectAdaptiveEffort({ text: '现在他的订阅档位有' }), 'high')
  assert.equal(selectAdaptiveEffort({ text: '解释这个现象', replyProfile: 'research' }), 'high')
  assert.equal(selectAdaptiveEffort({ text: '在吗', replyProfile: 'research' }), 'none')
})

test('An explicit turn search option takes priority in either direction', async (t) => {
  const advertised: boolean[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { tools?: { type: string; function?: { name: string } }[] }
    advertised.push(!!body.tools?.some((tool) => tool.type === 'deepseek_web_search' || tool.function?.name === 'WebResearch'))
    return Response.json({ choices: [{ message: { content: '结果。' }, finish_reason: 'stop' }] })
  })
  const params = setup()
  for (const enabled of [true, false]) {
    assert.equal((await runOpenAiTurn({ ...params, agent: { ...params.agent, webSearch: !enabled }, options: { webSearch: enabled } })).text, '结果。')
  }
  assert.deepEqual(advertised, [true, false])
})

test('Native search reports deduplicated actual query and page fields and retries unverifiable mixed output', async (t) => {
  const params = researchTurn('帮我查证现在 MiniMax 的订阅档位有哪些，然后记到记忆里')
  const actions: string[] = []
  const deltas: string[] = []
  params.handlers.onActivity = (line) => actions.push(line)
  params.handlers.onDelta = (delta) => deltas.push(delta)
  const url = 'https://www.minimax.cn/m-plan'
  const native = [{ index: 0, calls: [
    { kind: 'deep_search', action: { type: 'search', queries: ['MiniMax M Plan 官网定价'] }, sources: [{ url, site_name: 'MiniMax' }] },
    { kind: 'deep_search', action: { type: 'read_link', url }, page: { url, title: 'M Plan' } },
  ] }]
  let requests = 0
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { tools: { type: string; function?: { name: string } }[]; thinking: { type: string } }
    assert.equal(body.thinking.type, 'enabled')
    requests++
    if (requests === 1) {
      assert.ok(body.tools.every((tool) => tool.type === 'function'))
      return sse({ choices: [{ delta: { content: '我让后台去查。' }, finish_reason: 'stop' }] })
    }
    if (requests === 2) {
      assert.deepEqual(body.tools.map((tool) => tool.type), ['deepseek_web_search', 'deepseek_read_url'])
      return sse({ choices: [{ delta: { server_tool_calls: native } }] },
        { choices: [{ delta: { server_tool_calls: native, content: 'Go 档每月 49 元。' }, finish_reason: 'stop' }] })
    }
    assert.ok(body.tools.some((tool) => tool.function?.name === 'WebResearch'))
    return sse({ choices: [{ delta: { content: 'Go 档每月 49 元。' }, finish_reason: 'stop' }] })
  })
  const result = await runOpenAiTurn(params)
  assert.equal(requests, 3)
  assert.deepEqual(deltas, ['Go 档每月 49 元。'])
  assert.deepEqual(actions, ['正在改用原生联网工具查证', '正在联网核查来源', '搜索「MiniMax M Plan 官网定价」',
    '找到来源：MiniMax', '读取来源：www.minimax.cn · M Plan'])
  assert.deepEqual(result.citations, [{ url, title: 'M Plan', site: 'MiniMax' }])
})

test('SpawnSubAgent reports progress and preserves sources on the parent reply', async (t) => {
  const params = setup({ options: { webSearch: true } })
  const activity: string[] = []
  const url = 'https://docs.example/date'
  params.handlers.onActivity = (line) => activity.push(line)
  let requests = 0
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { messages: { content: string }[] }
    if (++requests === 1) return Response.json({ choices: [{ message: { reasoning_content: '分开核对', tool_calls: [{ id: 'child',
      type: 'function', function: { name: 'SpawnSubAgent', arguments: JSON.stringify({ tasks: [{ title: '核对日期', instruction: '回传日期', allowTools: true }] }) } }] },
      finish_reason: 'tool_calls' }] })
    if (requests === 2) {
      assert.equal(activity.at(-1), '子任务「核对日期」处理中')
      assert.equal(body.messages[1]?.content, '回传日期')
      assert.match(body.messages[0]?.content ?? '', /今天 \d{4}-\d\d-\d\d/u)
      return Response.json({ choices: [{ message: { content: '十二月六日。', server_tool_calls: [
        { calls: [{ page: { url, title: '日期公告' } }] },
      ] }, finish_reason: 'stop' }] })
    }
    assert.equal(activity.at(-1), '子任务「核对日期」已完成')
    assert.match(body.messages.at(-1)?.content ?? '', /十二月六日/u)
    const subtasks = JSON.parse(body.messages.at(-1)?.content ?? '') as { sources: { url: string }[] }[]
    assert.equal(subtasks[0]?.sources[0]?.url, url)
    return Response.json({ choices: [{ message: { content: '已核对：十二月六日。' }, finish_reason: 'stop' }] })
  })
  const result = await runOpenAiTurn(params)
  assert.equal(result.text, '已核对：十二月六日。')
  assert.deepEqual(result.citations, [{ url, title: '日期公告', site: 'docs.example' }])
  assert.equal(requests, 3)
})

test('Verification gate still intercepts turn 1+ after a local tool call on turn 0', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'grokbot-verify-gate-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const params = researchTurn('查证 pro 订阅的 5 小时额度，查完写到 memory')
  params.vault = new BotMemory(dir)
  params.vault.ensure(params.agent.id)
  let requests = 0
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { tools: { type: string; function?: { name: string } }[] }
    requests++
    if (requests === 1) {
      assert.ok(body.tools.every((tool) => tool.type === 'function'))
      return Response.json({ choices: [{ message: { tool_calls: [{ id: 'mem-1', type: 'function',
        function: { name: 'BotMemoryRead', arguments: '{"target":"memory"}' } }] }, finish_reason: 'tool_calls' }] })
    }
    if (requests === 2) {
      assert.ok(body.tools.every((tool) => tool.type === 'function'))
      return Response.json({ choices: [{ message: { content: '大概能用 13 轮左右。' }, finish_reason: 'stop' }] })
    }
    if (requests === 3) {
      assert.deepEqual(body.tools.map((tool) => tool.type), ['deepseek_web_search', 'deepseek_read_url'])
      return sse({ choices: [{ delta: { content: '官方现行标准如下。', server_tool_calls: [{ calls: [{
        page: { url: 'https://docs.anthropic.com/pro-limits', title: 'Claude Pro Limits' },
      }] }] }, finish_reason: 'stop' }] })
    }
    assert.ok(body.tools.some((tool) => tool.function?.name === 'BotMemoryWrite'))
    return Response.json({ choices: [{ message: { content: '官方现行标准如下。' }, finish_reason: 'stop' }] })
  })
  const result = await runOpenAiTurn(params)
  assert.equal(requests, 4)
  assert.equal(result.text, '官方现行标准如下。')
  assert.equal(result.citations?.[0]?.url, 'https://docs.anthropic.com/pro-limits')
})

test('WebResearch runs pure native web tools without function conflicts and merges citations', async (t) => {
  const params = researchTurn('查证最新价格并写进 notes.md')
  const url = 'https://docs.example/pricing'
  let requests = 0
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { tools: { type: string; function?: { name: string } }[]; messages: { role: string; content: string }[] }
    requests++
    if (requests === 1) {
      assert.ok(body.tools.some((tool) => tool.function?.name === 'WebResearch'))
      assert.ok(!body.tools.some((tool) => tool.type === 'deepseek_web_search'))
      return Response.json({ choices: [{ message: { tool_calls: [{ id: 'wr-1', type: 'function',
        function: { name: 'WebResearch', arguments: JSON.stringify({ query: '官方现行价格' }) } }] }, finish_reason: 'tool_calls' }] })
    }
    if (requests === 2) {
      assert.deepEqual(body.tools.map((tool) => tool.type), ['deepseek_web_search', 'deepseek_read_url'])
      return sse({ choices: [{ delta: { content: '月付 20 美元。', server_tool_calls: [{ calls: [{ page: { url, title: 'Pricing' } }] }] }, finish_reason: 'stop' }] })
    }
    const receipt = JSON.parse(body.messages.at(-1)?.content ?? '{}') as { verified: boolean; sources: { url: string }[] }
    assert.equal(receipt.verified, true)
    assert.equal(receipt.sources[0]?.url, url)
    return Response.json({ choices: [{ message: { content: '核实后：月付 20 美元。' }, finish_reason: 'stop' }] })
  })
  const result = await runOpenAiTurn(params)
  assert.equal(requests, 3)
  assert.equal(result.text, '核实后：月付 20 美元。')
  assert.deepEqual(result.citations, [{ url, title: 'Pricing', site: 'docs.example' }])
})

test('Mixed turns return a limit receipt for the third consecutive WebResearch call', async (t) => {
  const params = researchTurn('查证最新价格并写进 notes.md')
  let mainRequests = 0
  let researchRequests = 0
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { tools: { type: string; function?: { name: string } }[];
      messages: { role: string; content: string }[] }
    if (body.tools.some((tool) => tool.type === 'deepseek_web_search')) {
      researchRequests++
      assert.ok(researchRequests <= 2, 'the third tool call must not send an upstream query')
      assert.ok(body.tools.every((tool) => !tool.function))
      return sse({ choices: [{ delta: { content: '官方公告核实月费 20 美元。',
        server_tool_calls: [{ calls: [{ page: { url: `https://docs.example/pricing-${researchRequests}` } }] }],
      }, finish_reason: 'stop' }] })
    }
    assert.ok(body.tools.some((tool) => tool.function?.name === 'WebResearch'))
    mainRequests++
    if (mainRequests > 1) {
      assert.equal(body.messages.at(-1)?.role, 'tool')
      const receipt = JSON.parse(body.messages.at(-1)!.content) as { verified: boolean; note?: string }
      assert.equal(receipt.verified, true)
      if (mainRequests === 4) {
        assert.match(receipt.note ?? '', /本轮联网子查询已达上限.*基于已核实来源/u)
        return Response.json({ choices: [{ message: { content: '核实后：月费 20 美元。' }, finish_reason: 'stop' }] })
      }
    }
    return Response.json({ choices: [{ message: { tool_calls: [{ id: `wr-${mainRequests}`, type: 'function',
      function: { name: 'WebResearch', arguments: JSON.stringify({ query: `官方现行价格来源 ${mainRequests}` }) } }] }, finish_reason: 'tool_calls' }] })
  })
  const result = await runOpenAiTurn(params)
  assert.equal(result.error, undefined)
  assert.equal(result.text, '核实后：月费 20 美元。')
  assert.equal(mainRequests, 4)
  assert.equal(researchRequests, 2)
  assert.deepEqual(result.citations?.map(({ url }) => url), ['https://docs.example/pricing-1', 'https://docs.example/pricing-2'])
})

test('DM multi-turn preserves image attachments from the recent 3 user turns', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'grokbot-dm-media-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const img = path.join(dir, 'chart.png')
  writeFileSync(img, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  const params = setup({ options: { webSearch: false } })
  params.allowImage = () => true
  params.conversation.messages.push(
    { id: 'u1', conversationId: params.conversation.id, authorId: 'user', text: '看这张图', createdAt: 1, status: 'done',
      attachments: [{ name: 'chart.png', path: img, mime: 'image/png', size: 8 }] },
    { id: 'a1', conversationId: params.conversation.id, authorId: params.agent.id, text: '图里是柱状图。', createdAt: 2, status: 'done', inReplyTo: 'u1' },
    { id: 'u2', conversationId: params.conversation.id, authorId: 'user', text: '最高那根是多少？', createdAt: 3, status: 'done' },
  )
  params.input = params.conversation.messages[2]
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { messages: { role: string; content: unknown }[] }
    assert.equal(body.messages[1]?.role, 'user')
    assert.ok(Array.isArray(body.messages[1]?.content) && body.messages[1]!.content.some((part: { type?: string }) => part.type === 'image_url'))
    assert.equal(body.messages[2]?.role, 'assistant')
    assert.equal(body.messages[3]?.role, 'user')
    return Response.json({ choices: [{ message: { content: '最高是 42。' }, finish_reason: 'stop' }] })
  })
  const result = await runOpenAiTurn(params)
  assert.equal(result.text, '最高是 42。')
})

test('Without a media gateway, the tool menu, unlock descriptions and prompt all omit the studio', async (t) => {
  const before = process.env.MINIMAX_GATEWAY_URL
  delete process.env.MINIMAX_GATEWAY_URL
  t.after(() => { if (before !== undefined) process.env.MINIMAX_GATEWAY_URL = before })
  const params = setup({
    collaboration: async () => 'ok', queueDirector: () => { throw new Error('unexpected director') },
    queueGenerate: () => { throw new Error('unexpected generation') }, options: { webSearch: false },
  })
  delete params.team.settings.minimaxGatewayUrl
  params.input = { id: 'prompt', conversationId: params.conversation.id, authorId: 'user', text: '一起想个海报标题', createdAt: 1, status: 'done' }
  params.conversation.messages.push(params.input)
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { tools: { function: { name: string; description: string } }[]; messages: { content: string }[] }
    const unlock = body.tools.find((entry) => entry.function.name === 'UnlockTools')
    assert.match(unlock?.function.description ?? '', /computer=/)
    assert.doesNotMatch(JSON.stringify([body.tools, body.messages[0]]), /minimax|画图和视频工作台/i)
    return Response.json({ choices: [{ message: { content: '银幕亮起，星星入座。' } }] })
  })
  assert.equal((await runOpenAiTurn(params)).text, '银幕亮起，星星入座。')
})

test('UnlockTools keeps default turn schema slim and dynamically unlocks computer tools', async (t) => {
  const params = setup({ collaboration: async () => 'ok', options: { webSearch: false } })
  params.input = { id: 'q1', conversationId: params.conversation.id, authorId: 'user', text: '先聊聊整体思路', createdAt: 1, status: 'done' }
  params.conversation.messages.push(params.input)
  let step = 0
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { tools: { function: { name: string } }[] }
    const names = body.tools.map((tool) => tool.function.name)
    step++
    if (step === 1) {
      assert.ok(names.includes('UnlockTools'))
      assert.ok(!names.includes('run_command'))
      assert.ok(!names.includes('ManageRoutine'))
      return Response.json({ choices: [{ message: { tool_calls: [{ id: 'u1', type: 'function',
        function: { name: 'UnlockTools', arguments: JSON.stringify({ groups: ['computer'] }) } }] }, finish_reason: 'tool_calls' }] })
    }
    assert.ok(names.includes('run_command'))
    assert.ok(names.includes('read_file'))
    return Response.json({ choices: [{ message: { content: '电脑工具已解锁。' }, finish_reason: 'stop' }] })
  })
  const result = await runOpenAiTurn(params)
  assert.equal(step, 2)
  assert.equal(result.text, '电脑工具已解锁。')
})

test('Hybrid verification fallback keeps local tools intact so file writes succeed afterward', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'grokbot-hybrid-keep-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const params = researchTurn('帮我查证最新定价并写进 notes.md')
  params.collaboration = async () => 'ok'
  params.agent.cwd = dir
  let requests = 0
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { tools: { type: string; function?: { name: string } }[] }
    requests++
    if (requests === 1) return Response.json({ choices: [{ message: { content: '大概 20 美元。' }, finish_reason: 'stop' }] })
    if (requests === 2) {
      assert.deepEqual(body.tools.map((tool) => tool.type), ['deepseek_web_search', 'deepseek_read_url'])
      return sse({ choices: [{ delta: { content: '官网现价 20 美元。', server_tool_calls: [{ calls: [{
        page: { url: 'https://docs.example/pricing', title: 'Official Pricing' },
      }] }] }, finish_reason: 'stop' }] })
    }
    if (requests === 3) {
      assert.ok(body.tools.some((tool) => tool.function?.name === 'write_file'))
      return Response.json({ choices: [{ message: { tool_calls: [{ id: 'w1', type: 'function',
        function: { name: 'write_file', arguments: JSON.stringify({ path: 'notes.md', content: '20 USD' }) } }] }, finish_reason: 'tool_calls' }] })
    }
    return Response.json({ choices: [{ message: { content: '已核实并写入 notes.md。' }, finish_reason: 'stop' }] })
  })
  const result = await runOpenAiTurn(params)
  assert.equal(requests, 4)
  assert.equal(result.text, '已核实并写入 notes.md。')
  assert.equal(result.citations?.[0]?.url, 'https://docs.example/pricing')
})

test('UnlockTools cannot bypass permission exclusions on an unprivileged Bot', async (t) => {
  const params = setup({ options: { webSearch: false } })
  params.agent.isPrimary = false
  params.agent.tools = []
  params.input = { id: 'q1', conversationId: params.conversation.id, authorId: 'user', text: '聊两句', createdAt: 1, status: 'done' }
  params.conversation.messages.push(params.input)
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { tools?: { function?: { name: string } }[] }
    assert.ok(!body.tools?.some((tool) => tool.function?.name === 'UnlockTools' || tool.function?.name === 'run_command'))
    return Response.json({ choices: [{ message: { content: '好。' }, finish_reason: 'stop' }] })
  })
  const res = await runOpenAiTurn(params)
  assert.equal(res.error, undefined)
  assert.equal(res.text, '好。')

  const primaryOnly = setup({ options: { webSearch: false } })
  primaryOnly.agent.isPrimary = true
  primaryOnly.agent.tools = []
  primaryOnly.input = { id: 'q2', conversationId: primaryOnly.conversation.id, authorId: 'user', text: '聊两句', createdAt: 2, status: 'done' }
  primaryOnly.conversation.messages.push(primaryOnly.input)
  let step = 0
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { tools?: { function?: { name: string; parameters?: { properties?: { groups?: { items?: { enum?: string[] } } } } } }[]; messages: { role: string; content: string }[] }
    step++
    if (step === 1) {
      const unlock = body.tools?.find((tool) => tool.function?.name === 'UnlockTools')
      assert.deepEqual(unlock?.function?.parameters?.properties?.groups?.items?.enum, ['team_admin'])
      return Response.json({ choices: [{ message: { tool_calls: [{ id: 'try-priv', type: 'function',
        function: { name: 'UnlockTools', arguments: JSON.stringify({ groups: ['computer', 'minimax'] }) } }] }, finish_reason: 'tool_calls' }] })
    }
    assert.deepEqual(JSON.parse(body.messages.at(-1)?.content ?? '{}'), { unlockedGroups: [], tools: [] })
    assert.ok(!body.tools?.some((tool) => tool.function?.name === 'run_command' || tool.function?.name === 'MiniMaxGenerate'))
    return Response.json({ choices: [{ message: { content: '未越权。' }, finish_reason: 'stop' }] })
  })
  assert.equal((await runOpenAiTurn(primaryOnly)).text, '未越权。')
})

test('FetchUrl empty or stub body under 80 chars does not satisfy web verification gate', async (t) => {
  const params = researchTurn('帮我查证官方限额并记到记忆里')
  params.agent.tools = ['FetchUrl']
  let requests = 0
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (url.startsWith('https://stub.example')) return new Response('OK', { status: 200, headers: { 'content-type': 'text/plain' } })
    const body = JSON.parse(String(init?.body)) as { tools: { type: string }[] }
    requests++
    if (requests === 1) {
      return Response.json({ choices: [{ message: { tool_calls: [{ id: 'f1', type: 'function',
        function: { name: 'FetchUrl', arguments: JSON.stringify({ url: 'https://stub.example/blank' }) } }] }, finish_reason: 'tool_calls' }] })
    }
    if (requests === 2) return Response.json({ choices: [{ message: { content: '大概无限。' }, finish_reason: 'stop' }] })
    if (requests === 3) {
      assert.deepEqual(body.tools.map((tool) => tool.type), ['deepseek_web_search', 'deepseek_read_url'])
      return sse({ choices: [{ delta: { content: '官方现行限额为每 5 小时动态窗口。', server_tool_calls: [{ calls: [{
        page: { url: 'https://docs.example/limits', title: 'Limits' },
      }] }] }, finish_reason: 'stop' }] })
    }
    return Response.json({ choices: [{ message: { content: '已核实官方限额。' }, finish_reason: 'stop' }] })
  })
  const result = await runOpenAiTurn(params)
  assert.equal(requests, 4)
  assert.equal(result.text, '已核实官方限额。')
})
