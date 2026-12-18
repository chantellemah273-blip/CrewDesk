import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { Approvals } from './approvals.js'
import { sanitizeBubbleText, splitBubbleReply } from './bubbles.js'
import { splitChoiceReply } from './choices.js'
import { subscribe } from './events.js'
import { Memory } from './memory.js'
import { Orchestrator } from './orchestrator.js'
import { buildSystemPrompt } from './prompt.js'
import { Store } from './store.js'
import { defaultTeam } from './team.js'
import type { Message, ServerEvent } from '../shared/types.js'

test('sanitizeBubbleText 与 splitBubbleReply 裁剪至最多 4 字且不破坏选择卡', () => {
  assert.equal(sanitizeBubbleText('  图片好了！ '), '图片好了')
  assert.equal(sanitizeBubbleText('古风美女图好啦'), '古风美女')
  assert.equal(sanitizeBubbleText('图好咯😈！'), '图好咯😈')
  assert.equal(sanitizeBubbleText('   。。。  '), '')

  const beforeChoices = splitBubbleReply('已帮你查清。\n<bot-bubble>查完啦！</bot-bubble>\n<bot-choices>{"question":"下一步？","options":["继续","结束"]}</bot-choices>')
  assert.equal(beforeChoices.bubble, '查完啦')
  const parsed = splitChoiceReply(beforeChoices.text)
  assert.equal(parsed.text, '已帮你查清。')
  assert.equal(parsed.choiceCard?.options.length, 2)

  const afterChoices = splitBubbleReply('做好了。<bot-choices>{"question":"看看？","options":["打开","算了"]}</bot-choices><bot-bubble>图片好了</bot-bubble>')
  assert.equal(afterChoices.bubble, '图片好了')
  assert.equal(splitChoiceReply(afterChoices.text).choiceCard?.question, '看看？')

  const truncated = splitBubbleReply('正文在这<bot-bubble>未闭合')
  assert.equal(truncated.text, '正文在这')
  assert.equal(truncated.bubble, undefined)
})

test('Orchestrator 流式过滤 <bot-bubble> 并发射 bot:bubble，异步出图则延迟至渲染完成', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsb-bubble-'))
  const originalFetch = globalThis.fetch
  let mode: 'direct' | 'render' = 'direct'

  try {
    const team = defaultTeam(dir)
    team.settings.minimaxGatewayUrl = 'http://studio.test'
    team.providers.deepseek = { kind: 'openai', label: 'mock', baseUrl: 'http://relay.test', apiKey: 'sk-test-key' }
    let renderStep = 0

    globalThis.fetch = (async () => {
      if (mode === 'render' && renderStep === 0) {
        renderStep = 1
        const sse = [
          `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_dir_1', type: 'function', function: { name: 'MiniMaxDirector', arguments: JSON.stringify({ task: '画古风美女', kind: 'image' }) } }] } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 10 } })}\n\n`,
          'data: [DONE]\n\n',
        ].join('')
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      const reply = mode === 'direct'
        ? '已经帮你修好啦。<bot-bubble>修好跑通！</bot-bubble>'
        : '我让工作台开始画了。<bot-bubble>古风图好啦</bot-bubble>'
      const sse = [
        ...Array.from(reply).map((ch) => `data: ${JSON.stringify({ choices: [{ delta: { content: ch } }] })}\n\n`),
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 10 } })}\n\n`,
        'data: [DONE]\n\n',
      ].join('')
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }) as typeof fetch

    const store = new Store(dir)
    store.seed(team)
    const capturedBubbles: Array<Extract<ServerEvent, { type: 'bot:bubble' }>> = []
    const deltas: string[] = []
    const doneMessages: Message[] = []
    const idleSignals: number[] = []
    const queuedRenderBubbles: Array<{ id: string; text: string }> = []
    let renderCallCount = 0

    const unsub = subscribe((ev) => {
      if (ev.type === 'bot:bubble') capturedBubbles.push(ev)
      if (ev.type === 'message:delta') deltas.push(ev.delta)
      if (ev.type === 'message:done' && ev.message.authorId === 'zongmi') doneMessages.push(ev.message)
      if (ev.type === 'round' && ev.conversationId === 'dm-zongmi' && !ev.running) idleSignals.push(Date.now())
    })

    const orch = new Orchestrator(() => team, store, new Approvals(), new Memory(dir), () => true, {
      createBot: () => { throw new Error('unused') },
      setRenderBubble: (messageId, text) => queuedRenderBubbles.push({ id: messageId, text }),
      director: (c, _input, agentId): Message => {
        renderCallCount++
        const msg: Message = {
          id: `render-${renderCallCount}`,
          conversationId: c.id,
          authorId: agentId,
          text: '',
          status: 'streaming',
          createdAt: Date.now(),
        }
        store.addMessage(c.id, msg)
        return msg
      },
    })

    try {

      const waitNextDone = (afterCount: number) => new Promise<Message>((resolve) => {
        if (doneMessages.length > afterCount) return resolve(doneMessages[doneMessages.length - 1]!)
        const stop = subscribe((ev) => {
          if (ev.type === 'message:done' && ev.message.authorId === 'zongmi' && doneMessages.length > afterCount) {
            stop()
            resolve(ev.message)
          }
        })
      })
      const waitIdle = (afterCount: number) => new Promise<void>((resolve) => {
        if (idleSignals.length > afterCount) return resolve()
        const stop = subscribe((ev) => {
          if (ev.type === 'round' && ev.conversationId === 'dm-zongmi' && !ev.running && idleSignals.length > afterCount) {
            stop()
            resolve()
          }
        })
      })

      orch.post('dm-zongmi', '帮我看一下这个配置')
      const finalDirect = await waitNextDone(0)
      await waitIdle(0)

      assert.equal(finalDirect.text, '已经帮你修好啦。')
      assert.equal(deltas.join(''), '已经帮你修好啦。')
      assert.doesNotMatch(deltas.join(''), /bot-bubble|修好跑通/)
      assert.equal(capturedBubbles.length, 1)
      assert.equal(capturedBubbles[0]?.agentId, 'zongmi')
      assert.equal(capturedBubbles[0]?.text, '修好跑通')

      // Check prompt includes bubble instruction for DM/group, excludes for bot_dm
      const dmConv = store.get('dm-zongmi')!
      const dmPrompt = buildSystemPrompt(team, dmConv, team.agents[0]!)
      const botDmPrompt = buildSystemPrompt(team, { ...dmConv, kind: 'bot_dm' }, team.agents[0]!)
      assert.match(dmPrompt, /<bot-bubble>/)
      assert.doesNotMatch(botDmPrompt, /<bot-bubble>/)

      // Verify split direct render delay path when setRenderBubble is invoked
      mode = 'render'
      const prevCount = doneMessages.length
      orch.post('dm-zongmi', '请帮我画一张古风美女图，要求高清细节', { thinking: true })
      await waitNextDone(prevCount)
      await waitIdle(1)
      assert.equal(renderCallCount, 1)
      assert.equal(queuedRenderBubbles.length, 1)
      assert.deepEqual(queuedRenderBubbles[0], { id: 'render-1', text: '古风图好' })
      assert.equal(capturedBubbles.length, 1)
    } finally {
      orch.stop('dm-zongmi')
      store.flushAll()
      unsub()
    }
  } finally {
    globalThis.fetch = originalFetch
    rmSync(dir, { recursive: true, force: true })
  }
})
