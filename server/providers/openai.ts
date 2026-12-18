import { readFileSync, statSync } from 'node:fs'
import { needsApproval, reviewByRules } from '../approvals.js'
import { buildDmTurnMessages, buildSystemPrompt, buildTurnPrompt, contextMessages, localPromptDate, needsWebVerification, quotedMessage, requiresWebEvidence, skillQuota, skillsFor, stripSkip, WEB_VERIFICATION_RULE } from '../prompt.js'
import { COMPUTER_TOOLS, DEEPSEEK_MODEL } from '../../shared/catalog.js'
import type { Citation, Message, MessageMedia, MessageUsage, ProviderDef } from '../../shared/types.js'
import { configuredGateway, fetchMiniMaxAsset } from '../minimax-bridge.js'
import { createSkillLoader, LOCAL_TOOLS, runLocalTool, summarizeLocalTool, TOOL_GROUP_LABELS, toolGroupFor, type OptionalToolGroup } from './localtools.js'
import { emptyUsage, type RunTurnParams, type TurnResult } from './types.js'

interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | null | UserPart[]
  tool_calls?: ToolCall[]
  tool_call_id?: string
  reasoning_content?: string
  server_tool_calls?: ServerToolStep[]
}

type UserPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }
type AdaptiveEffort = 'none' | 'low' | 'high' | 'max'

export function selectAdaptiveEffort(input: { text: string; role?: string; replyProfile?: string; attachmentCount?: number; preferThinking?: boolean }): AdaptiveEffort {
  const text = input.text.trim()
  if (!input.attachmentCount && /^(?:在吗|收到|谢谢(?:你|啦)?|你好|您好|嗨|早安|晚安|好的|好|嗯|行|hi|hello|hey|thanks|ok(?:ay)?)[\p{P}\s]*$/iu.test(text)) return 'none'
  if (/复杂规划|深度(?:调研|分析)|多文件|长文(?:结构|大纲)|财务核算|多步|跨部门|逐(?:步|项)核算|预算差异|根因分析|(?:deep research|multi-step|root cause|across multiple files)/i.test(text) ||
      (input.role === '财务' && /核算|对账|预算|测算/.test(text)) || text.length > 2000) return 'max'
  if (input.preferThinking || input.replyProfile === 'research' || needsWebVerification(text) || /排查|排障|比较|分析|推导|debug/i.test(text)) return 'high'
  return 'low'
}

const childTools = new Set(['read_file', 'search_files', 'ListDir', 'SystemInfo', 'FetchUrl', 'WebResearch', 'BotMemoryRead', 'MiniMaxAssets', 'MiniMaxStatus'])

async function userContent(text: string, messages: Message[], params: RunTurnParams): Promise<ChatMessage['content']> {
  const parts: UserPart[] = [{ type: 'text', text }]
  let bytes = 0
  const originals = messages.flatMap((message) => quotedMessage(params.conversation, message) ?? [])
  const attachments = [...new Map([...messages, ...originals].flatMap((message) => message.attachments ?? [])
    .map((attachment) => [attachment.path, attachment])).values()]
  for (const attachment of attachments) {
    if (params.allowImage && !params.allowImage(attachment.path)) continue
    if ((/^text\//.test(attachment.mime) || ['application/json', 'application/xml'].includes(attachment.mime)) && parts.length <= 8) {
      try {
        if (statSync(attachment.path).size <= 32_000) parts.push({ type: 'text', text: '附件 ' + attachment.name + '\n' + readFileSync(attachment.path, 'utf8') })
      } catch { /* Keep the attachment reference from the transcript. */ }
      continue
    }
    if (!/^image\/(jpeg|png|gif|webp)$/.test(attachment.mime) || params.vault?.protects(attachment.path) && !params.allowImage?.(attachment.path)) continue
    try {
      const info = statSync(attachment.path)
      if (!info.isFile() || bytes + info.size > 24 * 1024 * 1024 || parts.length > 8) continue
      const image = readFileSync(attachment.path)
      bytes += image.length
      parts.push({ type: 'image_url', image_url: { url: `data:${attachment.mime};base64,${image.toString('base64')}` } })
    } catch { /* The transcript still carries the original attachment reference. */ }
  }
  const assets = originals.flatMap((message) => [...(message.media ?? []), ...(message.renderTasks ?? []).flatMap((task) => task.media ?? [])])
  for (const asset of [...new Map(assets.map((item) => [item.assetId, item])).values()]) {
    if (asset.kind !== 'image' || !asset.assetId || parts.length > 8 || bytes > 20 * 1024 * 1024) continue
    try {
      const signal = AbortSignal.any([params.signal, AbortSignal.timeout(3500)])
      let response = await fetchMiniMaxAsset(asset.assetId, 'thumbnail', params.team.settings, undefined, signal)
      if (!response.ok) {
        await response.body?.cancel()
        response = await fetchMiniMaxAsset(asset.assetId, 'file', params.team.settings, undefined, signal)
      }
      const mime = response.headers.get('content-type')?.split(';')[0]
      if (!response.ok || !mime || !/^image\/(jpeg|png|gif|webp)$/.test(mime) || !response.body) {
        await response.body?.cancel()
        continue
      }
      const chunks: Uint8Array[] = []
      const reader = response.body.getReader()
      let size = 0
      try {
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break
          size += value.byteLength
          if (bytes + size > 24 * 1024 * 1024) break
          chunks.push(value)
        }
      } finally { await reader.cancel().catch(() => undefined); reader.releaseLock() }
      if (!chunks.length || bytes + size > 24 * 1024 * 1024) continue
      bytes += size
      parts.push({ type: 'image_url', image_url: { url: 'data:' + mime + ';base64,' + Buffer.concat(chunks).toString('base64') } })
    } catch { params.signal.throwIfAborted() }
  }
  return parts.length === 1 ? text : parts
}

interface ToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

interface Sources {
  citations?: unknown[]
  annotations?: unknown[]
  search_results?: unknown[]
}

interface ServerToolStep {
  reasoning_content?: string
  calls?: { action?: { queries?: string[]; url?: string }; sources?: unknown[]; page?: unknown }[]
}

interface CompletionMessage extends Sources {
  content?: string | null
  reasoning_content?: string | null
  tool_calls?: { index?: number; id?: string; type?: string; function?: { name?: string; arguments?: string } }[]
  server_tool_calls?: ServerToolStep[]
}

interface CompletionChunk extends Sources {
  choices?: { delta?: CompletionMessage; message?: CompletionMessage; finish_reason?: string | null }[]
  usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_cache_hit_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } }
  error?: { message?: string }
}

const WEB_TOOLS = ['deepseek_web_search', 'deepseek_read_url'].map((name) => ({ type: name, name }))
const MAX_WEB_RESEARCH_CALLS = 2

function addUsage(total: MessageUsage, usage: NonNullable<CompletionChunk['usage']>): void {
  total.inputTokens += usage.prompt_tokens ?? 0
  total.outputTokens += usage.completion_tokens ?? 0
  total.cacheReadTokens += usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? 0
}

export function officialDeepSeek(baseUrl?: string): boolean {
  try {
    return new URL(baseUrl ?? '').origin === 'https://api.deepseek.com'
  } catch {
    return false
  }
}

export function openAiApiKey(provider: ProviderDef): string | undefined {
  return provider.apiKey || (officialDeepSeek(provider.baseUrl) ? process.env.DEEPSEEK_API_KEY?.trim() : undefined)
}

function chatRequest(provider: ProviderDef, body: object, signal: AbortSignal): Promise<Response> {
  const baseUrl = provider.baseUrl?.replace(/\/+$/, '')
  if (!baseUrl) throw new Error('请先设置 API 提供商的地址。')
  const apiKey = openAiApiKey(provider)
  if (officialDeepSeek(baseUrl) && !apiKey) throw new Error('请在 CrewDesk 根目录把 .env.example 复制为 .env，填好 DEEPSEEK_API_KEY 后重启服务。')
  return fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey ?? 'none'}`, 'HTTP-Referer': 'https://github.com/chantellemah273-blip/CrewDesk', 'X-Title': 'CrewDesk' },
    body: JSON.stringify(body), signal,
  })
}

async function* completionChunks(res: Response): AsyncGenerator<CompletionChunk> {
  const contentType = res.headers.get('content-type') ?? ''
  if (/\bjson\b/i.test(contentType)) {
    yield await res.json() as CompletionChunk
    return
  }
  if (!res.body) throw new Error('API 响应缺少数据流。')
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let frame: string[] = []
  let wireFormat: 'sse' | 'json' | undefined = contentType.includes('text/event-stream') ? 'sse' : undefined
  try {
    for (;;) {
      const { value, done } = await reader.read()
      buffer += done ? `${decoder.decode()}\n\n` : decoder.decode(value, { stream: true })
      const first = buffer.trimStart()[0]
      if (!wireFormat && first) wireFormat = first === '{' ? 'json' : 'sse'
      if (wireFormat === 'json') {
        if (!done) continue
        yield JSON.parse(buffer) as CompletionChunk
        return
      }
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const raw of lines) {
        const line = raw.trim()
        if (line.startsWith('data:')) {
          const payload = line.slice(5).trim()
          if (payload === '[DONE]') return
          // Include compatible gateways that omit the blank line between complete JSON records.
          if (frame.length === 0) {
            const chunk = parseChunk(payload)
            if (chunk) {
              yield chunk
              continue
            }
          }
          frame.push(payload)
        } else if (line === '' && frame.length > 0) {
          const chunk = parseChunk(frame.join('\n'))
          frame = []
          if (chunk) yield chunk
        }
      }
      if (done) return
    }
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

function parseChunk(text: string): CompletionChunk | undefined {
  try {
    const chunk = JSON.parse(text) as CompletionChunk | null
    return chunk && typeof chunk === 'object' ? chunk : undefined
  } catch {
    return undefined
  }
}

function sourceObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {}
}

function validUrl(value: unknown): URL | undefined {
  if (typeof value !== 'string') return
  try {
    const url = new URL(value)
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url
  } catch {
    // An upstream citation can contain an unsupported or malformed URL.
  }
}

function addCitation(target: Map<string, Citation>, value: unknown): void {
  const outer = sourceObject(value)
  const item = { ...outer, ...sourceObject(outer.url_citation) }
  const url = validUrl(typeof value === 'string' ? value : item.url ?? item.link)
  if (!url) return
  const existing = target.get(url.href)
  const title = typeof item.title === 'string' ? item.title.trim() : ''
  const site = item.site_name ?? item.site
  const icon = validUrl(item.site_icon ?? item.icon)?.href ?? existing?.icon
  target.set(url.href, {
    url: url.href,
    title: existing && existing.title !== url.hostname && existing.title !== url.href ? existing.title : title || existing?.title || url.hostname,
    site: typeof site === 'string' && site.trim() ? site : existing?.site ?? url.hostname,
    ...(icon ? { icon } : {}),
  })
}

function addSources(target: Map<string, Citation>, item: Sources): void {
  for (const list of [item.citations, item.annotations, item.search_results]) {
    if (Array.isArray(list)) for (const source of list) addCitation(target, source)
  }
}

/** Small, tool-free completion shared by smart routing and background notes. */
export async function requestOpenAiText(provider: ProviderDef, model: string, system: string, prompt: string, signal: AbortSignal, deepSeek = officialDeepSeek(provider.baseUrl) || model === DEEPSEEK_MODEL): Promise<string> {
  const messages = [{ role: 'system', content: system }, { role: 'user', content: prompt }]
  const request = { model: deepSeek ? DEEPSEEK_MODEL : model, messages, stream: false }
  let res = await chatRequest(provider, { ...request, ...(deepSeek ? { thinking: { type: 'disabled' } } : {}) }, signal)
  if (deepSeek && [400, 422].includes(res.status)) {
    await res.body?.cancel()
    res = await chatRequest(provider, request, signal)
  }
  if (!res.ok) {
    await res.body?.cancel()
    throw new Error(`${provider.label} returned HTTP ${res.status}`)
  }
  let text = ''
  for await (const chunk of completionChunks(res)) {
    if (chunk.error?.message) throw new Error(chunk.error.message)
    text += chunk.choices?.[0]?.message?.content ?? chunk.choices?.[0]?.delta?.content ?? ''
  }
  return text
}

/** Streams OpenAI-compatible replies and feeds local function results into subsequent requests. */
export async function runOpenAiTurn(params: RunTurnParams): Promise<TurnResult> {
  const { team, conversation, agent, provider, signal, handlers, note, notes, options, subtask } = params
  const started = Date.now()
  const cwd = agent.cwd ?? team.workspace
  const allowOutside = !subtask && (agent.autoApproveTools || agent.permissionMode === 'bypassPermissions')
  const deepSeek = agent.provider === 'deepseek' || officialDeepSeek(provider.baseUrl) || agent.model === DEEPSEEK_MODEL
  const model = deepSeek ? DEEPSEEK_MODEL : agent.model
  const input = params.input ?? contextMessages(team, conversation, agent.id).findLast((message) => message.authorId === 'user' || message.authorId === 'routine')
  const canvasId = conversation.minimaxCanvasId ?? conversation.messages.flatMap((message) => message.renderTasks ?? [])
    .findLast((task) => task.canvasId)?.canvasId
  const voiceChat = deepSeek && params.voiceMode === 'chat'
  const voiceDispatch = deepSeek && params.voiceMode === 'work' && params.voiceTeamTools?.includes('MessageBot')
  const voiceRoutine = !!params.voiceMode && !!params.voiceTeamTools?.includes('ManageRoutine')
  const effort = subtask?.effort ?? (voiceChat || voiceDispatch ? 'none' : input ? selectAdaptiveEffort({
    text: input.text, role: agent.role, replyProfile: agent.replyProfile, attachmentCount: input.attachments?.length,
    preferThinking: params.backgroundWork || !params.voiceMode && agent.thinking && !agent.devil,
  }) : 'low')
  let sendEffort = deepSeek
  const quota = skillQuota(team, agent)
  const skills = skillsFor(team, agent)
  const loadSkill = createSkillLoader(skills, quota, params.explicitSkillId)
  const writer = agent.id === 'writer'
  const collaboration = !!params.collaboration && !subtask
  let webSearch = deepSeek && !writer && (!subtask || subtask.allowTools) &&
    (options?.webSearch ?? agent.webSearch ?? team.settings.defaultWebSearch ?? true)
  const eligibleTools = LOCAL_TOOLS.filter((tool) => {
    if (tool.name === 'UnlockTools') return false
    if (toolGroupFor(tool.name) === 'minimax' && !configuredGateway(team.settings)) return false
    if (subtask && (!subtask.allowTools || !childTools.has(tool.name))) return false
    if (tool.name === 'ListBots') return collaboration
    if (tool.name === 'WebResearch') return webSearch
    if (writer) return collaboration && ['read_file', 'search_files', 'ListDir', 'SystemInfo'].includes(tool.name)
    if (tool.name === 'ManageRoutine') return collaboration && (params.voiceTeamTools?.includes(tool.name) ?? !params.voiceMode)
    if (['ReactToMessage', 'MessageBot', 'CreateBot', 'CreateGroupChat'].includes(tool.name)) {
      return collaboration && (params.voiceTeamTools?.includes(tool.name) ?? true)
    }
    if (tool.name === 'SpawnSubAgent') return !subtask && (collaboration || deepSeek && (agent.isPrimary || !!agent.autonomousMode))
    if (tool.name === 'LoadSkill') return quota > 0 && Object.keys(skills).length > 0
    if (tool.name === 'BotMemoryRead' || tool.name === 'BotMemoryWrite') return !!params.vault && (!subtask || tool.name === 'BotMemoryRead')
    if (tool.name === 'MiniMaxDirector') return !!params.queueDirector && (collaboration || agent.isPrimary || agent.tools.includes(tool.permissionName))
    if (tool.name === 'MiniMaxGenerate') return collaboration ? !!params.queueGenerate : agent.tools.includes(tool.permissionName)
    if (['MiniMaxAssets', 'MiniMaxStatus'].includes(tool.name) && collaboration) return !!(params.queueDirector || params.queueGenerate)
    return (collaboration ? COMPUTER_TOOLS : agent.tools).includes(tool.permissionName)
  })
  const inputText = input?.text ?? ''
  const lazyGroupGating = deepSeek && !writer && !subtask && !params.voiceMode && !!inputText.trim()
  const availableOptionalGroups = new Set<OptionalToolGroup>(
    eligibleTools.flatMap((tool) => {
      const group = toolGroupFor(tool.name)
      return group && group !== 'core' ? [group] : []
    }),
  )
  const activeGroups = new Set<OptionalToolGroup>()
  if (!lazyGroupGating) {
    for (const group of availableOptionalGroups) activeGroups.add(group)
  } else {
    if (availableOptionalGroups.has('computer') && (
      agent.role === 'IT' || agent.tools.some((t) => ['Bash', 'Read', 'Write', 'Edit'].includes(t)) ||
      !!input?.attachments?.length ||
      /(?:本机|电脑|文件|目录|代码|脚本|命令|终端|端口|剪贴板|系统信息|磁盘|路径|写进|写入|read_file|write_file|edit_file|run_command|ListDir|SystemInfo|\.md\b)/iu.test(inputText)
    )) activeGroups.add('computer')
    if (availableOptionalGroups.has('minimax') && (
      ['图像制作', '视频制作'].includes(agent.role) ||
      agent.tools.some((t) => ['MiniMaxDirector', 'MiniMaxGenerate'].includes(t)) ||
      !!canvasId || !!params.backgroundWork ||
      /(?:画|图|人像|画风|插画|写实|视频|短片|分镜|动画|漫剧|超分|配音|画布|素材|制作|工作台|导演|MiniMax)/iu.test(inputText)
    )) activeGroups.add('minimax')
    if (availableOptionalGroups.has('team_admin') && (
      /(?:定时|提醒|每天|每周|工作日|分钟后|建群|拉群|新建.*bot|创建.*bot|子任务|并行|拆分任务|平权|routine|ManageRoutine|CreateBot|CreateGroupChat|SpawnSubAgent)/iu.test(inputText)
    )) activeGroups.add('team_admin')
  }
  const unlockToolDef = LOCAL_TOOLS.find((tool) => tool.name === 'UnlockTools')
  const currentLocalTools = () => {
    const unlocked = eligibleTools.filter((tool) => {
      const group = toolGroupFor(tool.name)
      return !group || group === 'core' || activeGroups.has(group)
    })
    const lockedGroups = [...availableOptionalGroups].filter((group) => !activeGroups.has(group))
    if (!lockedGroups.length || !unlockToolDef) return unlocked
    return [...unlocked, {
      ...unlockToolDef,
      description: unlockToolDef.description + lockedGroups.map((group) => group + '=' + TOOL_GROUP_LABELS[group]).join('，'),
      parameters: { type: 'object', properties: { groups: { type: 'array', items: { enum: lockedGroups }, minItems: 1 } }, required: ['groups'] },
    }]
  }
  const unlockTools = (groups: string[]): string => {
    const added: OptionalToolGroup[] = []
    for (const raw of groups) {
      if ((raw === 'computer' || raw === 'minimax' || raw === 'team_admin') && availableOptionalGroups.has(raw) && !activeGroups.has(raw)) {
        activeGroups.add(raw)
        added.push(raw)
      }
    }
    const unlockedNames = eligibleTools
      .filter((tool) => {
        const g = toolGroupFor(tool.name)
        return g && g !== 'core' && added.includes(g)
      })
      .map((tool) => tool.name)
    return JSON.stringify({ unlockedGroups: added, tools: unlockedNames })
  }
  const hasAnyFunctions = eligibleTools.length > 0
  const messages: ChatMessage[] = [{ role: 'system', content: null }]
  if (conversation.kind === 'dm' && !subtask) {
    const dmTurns = buildDmTurnMessages(team, conversation, agent, note, params.input?.id)
    const mediaTurnIndices = new Set(dmTurns.flatMap((entry, index) => {
      if (entry.role !== 'user' || !entry.sourceMessages.length) return []
      const hasRich = entry.sourceMessages.some((m) => !!m.attachments?.length || !!quotedMessage(conversation, m)?.attachments?.length ||
        !!quotedMessage(conversation, m)?.media?.length || !!quotedMessage(conversation, m)?.renderTasks?.some((t) => !!t.media))
      return hasRich ? [index] : []
    }).slice(-3))
    for (const [index, entry] of dmTurns.entries()) {
      const content = deepSeek && entry.role === 'user' && mediaTurnIndices.has(index)
        ? await userContent(entry.text, entry.sourceMessages, params)
        : entry.text
      messages.push({ role: entry.role, content })
    }
  } else {
    const userPrompt = subtask?.instruction ?? buildTurnPrompt(team, conversation, agent, false, note)
    messages.push({ role: 'user', content: deepSeek && input && !subtask ? await userContent(userPrompt, [input], params) : userPrompt })
  }
  let sendThinking = deepSeek || !!options?.thinking
  const usage = emptyUsage(model)
  usage.numTurns = 0
  let text = ''
  let reasoning = ''
  const citations = new Map<string, Citation>()
  const discoveredSources = new Map<string, Citation>()
  const verify = !params.voiceMode && conversation.kind !== 'bot_dm' && requiresWebEvidence(input?.text ?? subtask?.instruction ?? '')
  const verifyRequested = webSearch && verify
  const localIntent = !!input?.attachments?.length || !!params.explicitSkillId ||
    /(?:文件|目录|代码|脚本|命令|终端|端口|剪贴板|画一张|出图|生图|拍.*视频|短片|分镜|画布|超分|定时|提醒|派给|交给|建群|拉群|记住|记到|写入|写进|保存|记忆|日志|小组|成员|队友|同事|部门|有哪些\s*bot|问下|问问|转告|技能|skill|read_file|write_file|run_command|MiniMax|\bmemory\b|\.md\b)/iu.test(inputText)
  const isResearchBot = agent.replyProfile === 'research' || agent.role === '调研'
  const recentWebContext = conversation.kind === 'dm' &&
    contextMessages(team, conversation, agent.id, 4).some((message) => !!message.citations?.length)
  const directNativeResearch = deepSeek && webSearch && !subtask && !params.voiceMode && effort !== 'none' &&
    (!hasAnyFunctions || (!localIntent && (
      verify ||
      (isResearchBot && (needsWebVerification(inputText) || recentWebContext)) ||
      (recentWebContext && needsWebVerification(inputText))
    )))
  let nativeOnly = false
  let hasVerifiedSource = false
  let webResearchCalls = 0
  let retriedNativeWeb = false
  const reportedActivities = new Set<string>()
  const activity = (line: string) => {
    if (reportedActivities.has(line)) return
    reportedActivities.add(line)
    handlers.onActivity(line)
  }
  const reportNative = (steps: ServerToolStep[]) => {
    for (const step of steps) {
      for (const call of step.calls ?? []) {
        activity('正在联网核查来源')
        const queries = call.action?.queries
        for (const query of Array.isArray(queries) ? queries.slice(0, 4) : []) {
          if (typeof query === 'string' && query.trim()) activity('搜索「' + query.trim().slice(0, 85) + '」')
        }
        const page = sourceObject(call.page)
        const pageUrl = page.url ?? call.action?.url
        if (typeof pageUrl === 'string' && URL.canParse(pageUrl)) {
          const site = new URL(pageUrl).hostname
          if (site) activity('读取来源：' + site + (typeof page.title === 'string' ? ' · ' + page.title.slice(0, 65) : ''))
        }
        const sites = [...new Set((call.sources ?? []).flatMap((entry) => {
          const source = sourceObject(entry)
          return typeof source.site_name === 'string' ? [source.site_name] :
            call.action && typeof source.url === 'string' && URL.canParse(source.url) ? [new URL(source.url).hostname] : []
        }))].slice(0, 3)
        if (sites.length) activity('找到来源：' + sites.join('、').slice(0, 95))
        for (const source of call.sources ?? []) addCitation(discoveredSources, source)
        addCitation(citations, call.page)
      }
    }
  }
  const media = new Map<string, MessageMedia>()
  const directRenders = new Map<string, { id: string; receipt?: string }>()
  let backgroundRenderQueued = false
  const warnings = new Set<string>()
  const warn = (warning: string): void => {
    if (warnings.has(warning)) return
    warnings.add(warning)
    handlers.onActivity(warning)
  }
  const finish = (error?: string): TurnResult => {
    usage.durationMs = Date.now() - started
    if (deepSeek || options?.webSearch || agent.webSearch || citations.size > 0) {
      for (const match of text.matchAll(/\[([^\]\n]+)\]\(<?(https?:\/\/[^\s)>]+)>?(?:[ \t]+"[^"]*")?\)|^\[([^\]\n]+)\]:[ \t]+<?(https?:\/\/[^\s>]+)>?|<(https?:\/\/[^\s>]+)>/gim)) {
        addCitation(citations, { title: match[1] ?? match[3], url: match[2] ?? match[4] ?? match[5] })
      }
    }
    if (citations.size) {
      for (const [url, citation] of citations) {
        const found = discoveredSources.get(url)
        if (found) citations.set(url, { ...found, ...citation,
          title: citation.title === new URL(url).hostname ? found.title : citation.title,
          site: citation.site === new URL(url).hostname ? found.site : citation.site })
      }
    } else {
      for (const source of [...discoveredSources.values()].slice(0, 8)) addCitation(citations, source)
    }
    return { text: stripSkip(text), usage, error, reasoning: reasoning || undefined, citations: citations.size ? [...citations.values()] : undefined,
      media: media.size ? [...media.values()] : undefined, warnings: warnings.size ? [...warnings] : undefined }
  }

  const runWebResearch = async ({ query, focus }: { query: string; focus?: string }): Promise<string> => {
    if (webResearchCalls >= MAX_WEB_RESEARCH_CALLS) {
      return JSON.stringify({ verified: hasVerifiedSource, note: '本轮联网子查询已达上限，请直接基于已核实来源综合回复，未查实部分如实说明。' })
    }
    webResearchCalls++
    const cleanQuery = query.trim().slice(0, 600)
    if (!cleanQuery) throw new Error('请输入要核查的问题或关键词')
    const researchSignal = AbortSignal.any([signal, AbortSignal.timeout(45_000)])
    const researchSystem = localPromptDate() + '。你是事实核验员，只负责联网查证。优先打开官方一手页面与最新变更公告，核对生效日期与口径；二手聚合/第三方测算站只能作辅助且必须明确标明“非官方估算”。必须逐条给出原文证据摘录（含对应链接）以支撑每个核心数字或结论，严禁编造原文未出现的数字、日期或链接；查不到直接说明未查实及阻碍。结论控制在 1200 字内。'
    const researchMessages = [
      { role: 'system', content: researchSystem },
      { role: 'user', content: focus?.trim() ? `${cleanQuery}\n优先核对范围：${focus.trim().slice(0, 300)}` : cleanQuery },
    ]
    let researchEffort = sendEffort
    let researchThinking = sendThinking
    let res: Response | undefined
    for (;;) {
      const thinkingType = researchThinking ? 'enabled' : undefined
      res = await chatRequest(provider, {
        model,
        messages: researchMessages,
        stream: true,
        stream_options: { include_usage: true },
        tools: WEB_TOOLS,
        ...(researchEffort && thinkingType === 'enabled' ? { reasoning_effort: 'high' } : {}),
        ...(thinkingType ? { thinking: { type: thinkingType } } : {}),
      }, researchSignal)
      if (res.ok) break
      const detail = (await res.text().catch(() => '')).slice(0, 400)
      const compatibleError = res.status === 400 || res.status === 422
      if (compatibleError && researchEffort && thinkingType === 'enabled' && (/reasoning[_ ]effort/i.test(detail) || !/\bthinking\b|\btools?\b|deepseek_(?:web_search|read_url)/i.test(detail))) {
        researchEffort = false
      } else if (researchThinking && compatibleError && /\bthinking\b/i.test(detail) && !/deepseek_(?:web_search|read_url)/i.test(detail)) {
        researchThinking = false
      } else if (compatibleError) {
        return JSON.stringify({ verified: false, error: '当前接口不支持原生联网工具' })
      } else {
        throw new Error(`${provider.label} returned HTTP ${res.status}: ${detail}`)
      }
    }
    let summary = ''
    const beforeCitations = new Set(citations.keys())
    const beforeDiscovered = new Set(discoveredSources.keys())
    for await (const chunk of completionChunks(res)) {
      if (chunk.usage) addUsage(usage, chunk.usage)
      if (chunk.error?.message) throw new Error(chunk.error.message)
      addSources(citations, chunk)
      const choice = chunk.choices?.[0]
      const message = choice?.delta ?? choice?.message
      if (!message) continue
      if (message.server_tool_calls) reportNative(message.server_tool_calls)
      addSources(citations, message)
      if (message.content && summary.length < 16_000) summary += message.content
    }
    const openedSources: Citation[] = []
    for (const [url, citation] of citations) if (!beforeCitations.has(url)) openedSources.push(citation)
    const snippetSources: Citation[] = []
    for (const [url, citation] of discoveredSources) if (!beforeDiscovered.has(url) && !citations.has(url)) snippetSources.push(citation)
    const localSources = [...openedSources, ...snippetSources]
    const cleanSummary = summary.trim().slice(0, 1400)
    const verified = localSources.length > 0 && cleanSummary.length >= 8
    if (verified) hasVerifiedSource = true
    return JSON.stringify({
      verified,
      openedPages: openedSources.length,
      summary: cleanSummary,
      sources: localSources.slice(0, 8).map(({ title, url, site }) => ({ title, url, site })),
      ...(openedSources.length === 0 && snippetSources.length > 0 ? { note: '仅拿到搜索摘要链接，未打开完整页面正文，引用时需谨慎标注。' } : {}),
      ...(!verified ? { warning: '未拿到可核对的外部来源或有效正文' } : {}),
    })
  }

  const spawn = async (value: unknown): Promise<string> => {
    if (subtask || !Array.isArray(value) || value.length < 1 || value.length > 3) throw new Error('请提交 1–3 个独立子任务')
    const tasks = value.map((item: unknown) => {
      const task = sourceObject(item)
      if (typeof task.title !== 'string' || !task.title.trim() || typeof task.instruction !== 'string' || !task.instruction.trim()) throw new Error('子任务需要标题和指令')
      if (task.effort !== undefined && task.effort !== 'low' && task.effort !== 'high') throw new Error('子任务档位须为 low 或 high')
      return { title: task.title.trim().slice(0, 80), instruction: task.instruction.trim().slice(0, 12_000),
        effort: task.effort === 'high' ? 'high' as const : 'low' as const, allowTools: task.allowTools === true }
    })
    const results = await Promise.all(tasks.map(async ({ title, ...task }) => {
      handlers.onActivity('子任务「' + title + '」处理中')
      const result = await runOpenAiTurn({
        team, conversation: { ...conversation, minimaxCanvasId: canvasId, messages: [], sessions: {} }, agent, provider,
        signal: AbortSignal.any([signal, AbortSignal.timeout(90_000)]), subtask: task, options,
        handlers: { onDelta: () => {}, onActivity: (line) => activity("「" + title + "」" + line), onToolPermission: handlers.onToolPermission },
        vault: params.vault, getAgents: params.getAgents,
      })
      if (result.usage) {
        usage.inputTokens += result.usage.inputTokens
        usage.outputTokens += result.usage.outputTokens
        usage.cacheReadTokens += result.usage.cacheReadTokens
      }
      const sources = result.citations?.slice(0, 8)
      for (const source of sources ?? []) addCitation(citations, source)
      for (const asset of result.media ?? []) media.set(asset.url, asset)
      handlers.onActivity('子任务「' + title + '」' + (result.error ? '遇到问题' : '已完成'))
      return { title, conclusion: Array.from(result.text || result.error || '无结论').slice(0, 600).join(''),
        sources: sources?.map(({ url, title }) => ({ url, title })) }
    }))
    return JSON.stringify(results)
  }

  try {
    const initialMessageCount = messages.length
    const limit = subtask ? 8 : Math.max(1, agent.maxTurnsPerReply ?? team.settings.maxTurnsPerReply ?? 40)
    let toolSteps = 0
    for (let turn = 0; turn <= limit; turn++) {
      signal.throwIfAborted()
      usage.numTurns++
      const finalStep = backgroundRenderQueued || turn === limit || toolSteps >= limit
      const requestEffort = backgroundRenderQueued ? 'low' : effort
      const toolsAllowed = !finalStep && (!deepSeek || effort !== 'none' || voiceDispatch || voiceRoutine)
      let res: Response
      let bufferForVerification = false
      let exposedFunctions = false
      let activeToolsList = currentLocalTools()
      let activeToolNames = new Set<string>()
      for (;;) {
        const thinking = sendThinking ? (requestEffort === 'none' ? 'disabled' : 'enabled') : undefined
        activeToolsList = currentLocalTools()
        const activeLocal = webSearch ? activeToolsList : activeToolsList.filter((tool) => tool.name !== 'WebResearch')
        const activeFunctionTools = activeLocal.map((tool) => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.parameters } }))
        activeToolNames = new Set(activeLocal.map((tool) => tool.name))
        const useWebTools = toolsAllowed && webSearch && (nativeOnly || (directNativeResearch && !backgroundRenderQueued) || !activeFunctionTools.length)
        const useFunctions = toolsAllowed && !useWebTools
        exposedFunctions = useFunctions
        const tools = [...(useFunctions ? activeFunctionTools : []), ...(useWebTools ? WEB_TOOLS : [])]
        bufferForVerification = !finalStep && verifyRequested && !hasVerifiedSource && !text && !backgroundRenderQueued
        const instructions = subtask ? localPromptDate() + '。完成当前独立子任务，结论最多 600 字。工具限只读。' + (useWebTools || webSearch ? WEB_VERIFICATION_RULE : '') :
          buildSystemPrompt(team, conversation, agent, useWebTools || webSearch ? WEB_VERIFICATION_RULE : verify ? '缺少可核对的来源时直接说明。' : '', notes ?? '',
            useFunctions ? activeToolNames : undefined)
        const voiceInstruction = params.voiceMode ? '\n当前是实时语音，只回应用户眼下这句。开头一句只说关键结论，控制在 35 个字左右，禁止寒暄后转去讲历史任务。派出去后让后台 Bot 交付完整结果。缺少可核实的最新回执时不要说任务正在进行或已经完成。' : ''
        messages[0] = { role: 'system', content: instructions + voiceInstruction + (backgroundRenderQueued
          ? '\n制作状态由背景制作卡更新。用户只要求制作时，只返回 [skip]。如果用户还问了文字问题，只回答那个问题，省略派单确认。'
          : finalStep ? '\n本轮工具配额已用完，请根据现有结果汇报完成项和剩余阻碍。' : '') }
        const payload = messages.map(({ reasoning_content, server_tool_calls, ...message }) => ({
          ...message,
          ...(reasoning_content !== undefined && thinking === 'enabled' ? { reasoning_content } : {}),
          ...(webSearch && server_tool_calls ? { server_tool_calls } : {}),
        }))
        res = await chatRequest(provider, {
          model, messages: payload, stream: true, stream_options: { include_usage: true },
          ...(voiceChat ? { max_tokens: 160 } : {}),
          ...(sendEffort && thinking === 'enabled' ? { reasoning_effort: requestEffort } : {}),
          ...(tools.length ? { tools } : {}), ...(thinking ? { thinking: { type: thinking } } : {}),
        }, signal)
        if (res.ok) break
        const detail = (await res.text().catch(() => '')).slice(0, 400)
        const compatibleError = res.status === 400 || res.status === 422
        if (compatibleError && sendEffort && thinking === 'enabled' && (/reasoning[_ ]effort/i.test(detail) || !/\bthinking\b|\btools?\b|deepseek_(?:web_search|read_url)/i.test(detail))) {
          sendEffort = false
        } else if (thinking && compatibleError && (!useWebTools || /\bthinking\b/i.test(detail) && !/deepseek_(?:web_search|read_url)/i.test(detail))) {
          sendThinking = false
          warn('当前接口不支持 thinking 参数，已移除该参数并重试。')
        } else if (useWebTools && compatibleError && !nativeOnly && useFunctions &&
          /client tools can only be used together/i.test(detail)) {
          nativeOnly = true
        } else if (useWebTools && compatibleError) {
          webSearch = false
          nativeOnly = false
          warn('当前接口不支持 DeepSeek 原生联网工具，已自动关闭联网并重试。')
        } else {
          return finish(`${provider.label} returned HTTP ${res.status}: ${detail}`)
        }
      }

      const calls = new Map<number, ToolCall>()
      let turnText = ''
      let turnReasoning = ''
      let finalReason: string | null | undefined
      let nativeCalls: ServerToolStep[] | undefined
      let streamed = false
      let bufferedText = ''
      for await (const chunk of completionChunks(res)) {
        if (chunk.usage) addUsage(usage, chunk.usage)
        if (chunk.error?.message) return finish(chunk.error.message)
        addSources(citations, chunk)
        const choice = chunk.choices?.[0]
        const message = choice?.delta ?? choice?.message
        if (!message) continue
        streamed ||= choice?.delta !== undefined
        finalReason = choice?.finish_reason ?? finalReason
        nativeCalls = message.server_tool_calls ?? nativeCalls
        if (message.server_tool_calls) reportNative(message.server_tool_calls)
        if (choice?.message && nativeCalls) {
          const prior = nativeCalls.map((step) => step.reasoning_content ?? '').join('')
          if (prior) {
            reasoning += prior
            handlers.onReasoning?.(prior)
          }
        }
        if (message.reasoning_content) {
          turnReasoning += message.reasoning_content
          reasoning += message.reasoning_content
          handlers.onReasoning?.(message.reasoning_content)
        }
        addSources(citations, message)
        if (message.content) {
          bufferedText += !turnText && text ? '\n\n' + message.content : message.content
          turnText += message.content
        }
        if (bufferedText && (!bufferForVerification || citations.size || discoveredSources.size)) {
          text += bufferedText
          handlers.onDelta(bufferedText)
          bufferedText = ''
        }
        for (const [i, call] of (message.tool_calls ?? []).entries()) {
          if (call.type && call.type !== 'function') continue
          const index = call.index ?? i
          const current = calls.get(index) ?? { id: `call_${index}`, type: 'function', function: { name: '', arguments: '' } }
          if (call.id) current.id = call.id
          current.function.name += call.function?.name ?? ''
          current.function.arguments += call.function?.arguments ?? ''
          calls.set(index, current)
        }
      }
      const hasSources = hasVerifiedSource || !!(citations.size || discoveredSources.size)
      if (hasSources) hasVerifiedSource = true
      if (bufferForVerification && !calls.size && !hasSources) {
        if (webSearch && !retriedNativeWeb) {
          retriedNativeWeb = true
          if (hasAnyFunctions && localIntent && exposedFunctions && activeToolNames.has('WebResearch')) {
            activity('正在改用原生联网工具查证')
            const researchResult = await runWebResearch({ query: inputText.slice(0, 600) })
            const syntheticCallId = `verify_${turn}`
            messages.push(
              { role: 'assistant', content: null, tool_calls: [{ id: syntheticCallId, type: 'function',
                function: { name: 'WebResearch', arguments: JSON.stringify({ query: inputText.slice(0, 600) }) } }] },
              { role: 'tool', tool_call_id: syntheticCallId, content: researchResult },
            )
            if (hasVerifiedSource) continue
            return finish('联网没有返回可核对的来源。')
          }
          nativeOnly = true
          activity('正在改用原生联网工具查证')
          continue
        }
        return finish('联网没有返回可核对的来源。')
      }
      if (bufferForVerification && bufferedText && (hasSources || calls.size)) {
        text += bufferedText
        handlers.onDelta(bufferedText)
      }
      const earlierReasoning = (nativeCalls ?? []).map((step) => step.reasoning_content ?? '').join('')
      if (calls.size === 0 || finalReason === 'stop') {
        return finish(!text && finalReason === 'length' ? '模型在输出完整答复前达到了长度上限。' : undefined)
      }
      if (finalStep) break

      const toolCalls = [...calls.values()]
      const lastReasoning = streamed && turnReasoning.startsWith(earlierReasoning) ? turnReasoning.slice(earlierReasoning.length) : turnReasoning
      messages.push({ role: 'assistant', content: turnText || null, tool_calls: toolCalls, reasoning_content: lastReasoning, server_tool_calls: nativeCalls })
      let reactionOnly = toolCalls.length === 1 && toolCalls[0]?.function.name === 'ReactToMessage'
      let voicedHandoffAccepted = !!params.voiceMode && toolCalls.every((item) => item.function.name === 'MessageBot')
      for (const call of toolCalls) {
        signal.throwIfAborted()
        const tool = exposedFunctions ? activeToolsList.find((item) => item.name === call.function.name) : undefined
        let result: string
        try {
          if (toolSteps >= limit) throw new Error('本轮工具调用次数已用完')
          toolSteps++
          const args = sourceObject(JSON.parse(call.function.arguments || '{}'))
          if (!tool) throw new Error(`Tool is not enabled: ${call.function.name}`)
          handlers.onActivity(summarizeLocalTool(tool.name, args))
          const review = reviewByRules(team, tool.permissionName, args)
          // 全 Bot 通用策略：规则优先。只有「明确 require」或「策略要求且未开 autoApproveTools」才停。
          const mustAsk = tool.name !== 'ListBots' &&
            (review === 'require' || (review !== 'allow' && !agent.autoApproveTools && needsApproval(agent, tool.permissionName)))
          if (mustAsk && !(await handlers.onToolPermission?.(tool.permissionName, args, review === 'require'))) result = 'Denied by the boss. Explain what you wanted to do and stop.'
          else result = await runLocalTool(tool.name, args, cwd, allowOutside && (collaboration && !writer || agent.tools.includes(tool.permissionName)), signal, {
            settings: team.settings,
            canvasId,
            onMedia: (assets) => { for (const asset of assets) media.set(asset.url, asset) },
            onNotice: warn,
            vault: params.vault,
            getAgents: params.getAgents ?? (() => team.agents),
            spawn: subtask ? undefined : spawn,
            webResearch: webSearch ? runWebResearch : undefined,
            unlockTools: lazyGroupGating ? unlockTools : undefined,
            loadSkill,
            target: { conversationId: conversation.id, messageId: params.messageId, agentId: agent.id },
            onRender: handlers.onRender,
            queueDirector: params.queueDirector && ((request) => {
              const message = params.queueDirector!(request)
              backgroundRenderQueued = true
              return message
            }),
            queueGenerate: params.queueGenerate && ((request) => {
              const message = params.queueGenerate!(request)
              backgroundRenderQueued = true
              return message
            }),
            collaboration: params.collaboration,
            directRenders,
          })
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          if (tool?.name === 'MiniMaxStatus' || tool?.name === 'MiniMaxAssets') warn(message)
          result = `Error: ${message}`
        }
        if (voicedHandoffAccepted) {
          try {
            const receipts: unknown = JSON.parse(result)
            voicedHandoffAccepted = Array.isArray(receipts) && receipts.length > 0 &&
              receipts.every((item) => item?.status === 'scheduled' || item?.status === 'completed')
          } catch { voicedHandoffAccepted = false }
        }
        if (tool?.name === 'WebResearch' && !result.startsWith('Error:')) {
          try {
            const parsed = JSON.parse(result) as { verified?: boolean }
            if (parsed.verified) hasVerifiedSource = true
          } catch { /* ignore */ }
        }
        if ((tool?.name === 'FetchUrl' || tool?.name === 'fetch_url') && !result.startsWith('Error:')) {
          try {
            const parsed = JSON.parse(result) as { status?: number; finalUrl?: string; body?: string }
            if (typeof parsed.status === 'number' && parsed.status >= 200 && parsed.status < 400 &&
                typeof parsed.body === 'string' && parsed.body.trim().length >= 80) {
              const sourceUrl = parsed.finalUrl ?? (typeof JSON.parse(call.function.arguments || '{}').url === 'string'
                ? JSON.parse(call.function.arguments || '{}').url as string : undefined)
              if (sourceUrl) {
                addCitation(citations, sourceUrl)
                hasVerifiedSource = true
              }
            }
          } catch { /* fetch_url returns plain text */ }
        }
        reactionOnly &&= result.startsWith('已回应')
        const content = tool?.name === 'LoadSkill' || tool?.name === 'ManageRoutine' ? result
          : tool?.name === 'WebResearch' || tool?.name === 'FetchUrl' || tool?.name === 'fetch_url'
            ? result.slice(0, 16_000) : result.slice(0, 12_000)
        messages.push({ role: 'tool', tool_call_id: call.id, content })
      }
      if (voicedHandoffAccepted) {
        text = ''
        return finish()
      }
      if (reactionOnly) return finish()
      // Remove complete older tool exchanges together, keeping call/result pairs and loaded Skill instructions intact.
      const length = (item: ChatMessage) => (typeof item.content === 'string' ? item.content.length : 0) + (item.reasoning_content?.length ?? 0)
      let chars = messages.reduce((sum, item) => sum + length(item), 0)
      for (let i = initialMessageCount; chars > 110_000 && i < messages.length - toolCalls.length - 1;) {
        const before = messages[i]!
        const size = 1 + (before.tool_calls?.length ?? 0)
        if (before.role === 'user' || before.tool_calls?.some((call) => call.function.name === 'LoadSkill')) { i += size; continue }
        const old = messages.splice(i, size)
        chars -= old.reduce((sum, item) => sum + length(item), 0)
      }
    }
    return finish(text.trim() || media.size ? undefined : 'Ran out of tool steps before answering.')
  } catch (err) {
    return finish(signal.aborted ? 'Stopped.' : err instanceof Error ? err.message : String(err))
  }
}

/** Lists models from an OpenAI-compatible endpoint, for the provider status page. */
export async function listOpenAiModels(baseUrl: string, apiKey: string | undefined): Promise<string[]> {
  const res = await fetch(`${baseUrl}/models`, { headers: { authorization: `Bearer ${apiKey ?? 'none'}` }, signal: AbortSignal.timeout(15_000) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const data = (await res.json()) as { data?: { id?: string }[] }
  return (data.data ?? []).map((m) => m.id).filter((id): id is string => typeof id === 'string').sort()
}
