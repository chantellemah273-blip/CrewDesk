import type { Agent, Conversation, Message, Team } from '../shared/types.js'
import { renderReplyText } from '../shared/render-reply.js'
import { clipMemoryByLines } from './bot-memory.js'
import { choiceInstructions } from './choices.js'
import { bubbleInstructions } from './bubbles.js'

export const SKIP_TOKEN = '[skip]'
export const WEB_VERIFICATION_RULE = '问现价、订阅或版本时，联网核对当天官方一手来源和公告，二手测算须标非官方。只报现行项目，附原文链接，查不到说明阻碍，禁猜测或假称派活。'

export function localPromptDate(date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `今天 ${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}（周${'日一二三四五六'[date.getDay()]}）`
}

export function needsWebVerification(text: string): boolean {
  return /(?:查(?:一下|一查|资料|证|下|出)|搜(?:一下|索|资料)|查询|查查|查下|联网|检索|调研|核查|核对|现价|价格|多少钱|收费|订阅|档位|套餐|额度|限额|用量|上限|会员|官网|文档|版本|更新|发布|政策|公告|现在|当前|今年|今天|最新|多少|有哪些|对比|区别|评测|新闻|资料|怎么用|现行|实时|天气|股价|实测|测试|网友|社区|口碑|反馈|体验|数据|比例|比值|几轮|多少次|真的吗|靠谱吗|reddit|github|\b(?:look up|search|verify|research|latest|current|pricing|plans?|release|version|news|limits?|quota)\b)/iu.test(text)
}

export function requiresWebEvidence(text: string): boolean {
  return /(?:查证|查资料|搜资料|联网|官网|官方(?:来源|定价|发布)|现价|价格|多少钱|怎么收费|收费|订阅|档位|套餐|额度|限额|用量|上限|政策|公告|最新|评测|新闻|实时|股价|天气|\b(?:look up|latest|pricing|news|limits?|quota)\b)/iu.test(text)
}

const conciseReplyRule = '像熟人聊天，发表情、吐槽或闲聊时自然接梗，禁客服腔。正事直说结果再补两三句，要详解或代码再展开。'
const ambiguityRule = '口语漏字按语境领会，有歧义先答最可能的意思或问一句。'
export const devilReplyRule = '用创意搭档的口吻说话，走重度毒舌乐子人路线：嘴欠、自带黑色幽默和精准吐槽，敢接烂梗、敢甩直球锐评，不当端水大师也不装圣人。绝不说教，禁用“作为AI”“需要注意的是”等客服官话；闲聊直接损两句或接梗，干活照样嘴毒手快、先甩结果和要点，按用户要的深度和格式交付。'

function roster(team: Team, conversation: Conversation, self: Agent): string {
  return conversation.memberIds.flatMap((id) => {
    if (id === 'user') return [`- ${team.owner.name}`]
    const member = team.agents.find((item) => item.id === id)
    return member ? [`- ${member.name}${id === self.id ? '（你）' : ''}`] : []
  }).join('\n')
}

const languageRules = {
  zh: '用自然的简体中文回复。',
  ar: '用自然的埃及阿拉伯语口语回复。',
  en: '用英语回复。',
  auto: '跟随用户使用的语言。',
}

export function skillQuota(team: Team, agent: Agent): number {
  return agent.id === 'writer' ? 0 : Math.max(0, Math.min(3, agent.maxSkillsPerTurn ?? team.settings.maxSkillsPerTurn ?? 2))
}

export function skillsFor(team: Team, agent: Agent): Team['skills'] {
  return agent.id === 'writer' ? {} : team.skills
}

export function buildSystemPrompt(team: Team, conversation: Conversation, agent: Agent, extraToolsNote = '', notes = '',
  toolNames?: ReadonlySet<string>, date = new Date()): string {
  const scope = agent.scope ? `\n职责范围：${agent.scope}` : ''
  const summary = clipMemoryByLines(notes, 1200)
  const memory = summary ? `\n长期记忆（以当前请求为准）\n${summary}\n` : ''
  const place = conversation.kind === 'group' ? `群聊「${conversation.name}」` : '私聊'
  const replyStyle = agent.devil ? devilReplyRule : conciseReplyRule
  const choices = conversation.kind === 'bot_dm' ? '' : `\n${choiceInstructions}${bubbleInstructions}`
  const has = (name: string) => toolNames?.has(name) ?? false
  const cooperation = [
    '称呼队友用原名。',
    has('ListBots') ? '问小组或成员，调用 ListBots 核对。' : '',
    has('ManageRoutine') ? '定时任务用 ManageRoutine 查询、创建、修改或删除，勿手改文件或重复创建。变更成功后简短确认。' : '',
    conversation.kind === 'group' ? `群里没有新信息就回复 ${SKIP_TOKEN}，请队友接话用 @原名。` :
      has('MessageBot') ? '私聊派活必须调用 MessageBot，收到回执再确认。' : '',
  ].join('')
  const media = [
    has('MiniMaxDirector') ? '拍片/出图交 MiniMaxDirector，续作用原画布，点选卡片并入；' : '',
    has('MiniMaxGenerate') ? '单图LoRA/改图才用 MiniMaxGenerate。' : '',
    has('MiniMaxDirector') || has('MiniMaxGenerate')
      ? '收到制作卡即完成派单。' : '',
  ].join('')
  const memoryTools = [
    has('BotMemoryRead') ? `BotMemoryRead 查记忆与搜索日志${agent.isPrimary ? '（全队）' : ''}。` : '',
    has('BotMemoryWrite') ? 'BotMemoryWrite 只记稳定偏好规则（禁记临时搜索）。' : '',
  ].join('')
  const quota = skillQuota(team, agent)
  const compact = (value: string, max: number) => value.replace(/\s+/g, ' ').trim().slice(0, max)
  const skills = has('LoadSkill') && quota ? Object.entries(skillsFor(team, agent))
    .map(([id, skill]) => `- ${id}｜${compact(skill.name, 24)}｜${compact(skill.description, 22)}`).join('\n') : ''
  const skillIndex = skills ? `\n按任务自动调用 LoadSkill 读完整技能，每轮最多 ${quota} 个。\n${skills}` : ''
  return `全局总规矩

人设
${agent.personality.slice(0, 2400)}${scope}${memory}

你是${agent.name}，来自${team.company}。${place}。${localPromptDate(date)}
成员
${roster(team, conversation, agent)}

回复
直接回这句，省略署名。${languageRules[team.settings.language ?? 'auto']}${replyStyle}${ambiguityRule}${choices}

协作
${cooperation}
保留明确的审批要求，核验后再汇报。

工具
发文件单列绝对路径。${media}${memoryTools}${extraToolsNote}${skillIndex}`
}

export function contextCutoff(conversation: Conversation, agentId?: string): number {
  return Math.max(conversation.contextClearedAt ?? -1, agentId ? conversation.botContextClearedAt?.[agentId] ?? -1 : -1)
}

export function contextMessages(team: Team, conversation: Conversation, agentId?: string, limit = team.settings.contextWindowMessages ?? 16,
  includeEphemeral = false) {
  const cutoff = contextCutoff(conversation, agentId)
  const max = Math.max(1, Math.min(100, limit))
  const recent: Conversation['messages'] = []
  for (let index = conversation.messages.length - 1; index >= 0 && recent.length < max; index--) {
    const message = conversation.messages[index]!
    if (!includeEphemeral && message.ephemeral) continue
    if (message.createdAt > cutoff && (message.status === 'done' || message.status === 'error' && message.renderTasks?.length) &&
      (message.text.trim() || message.choiceCard || message.media?.length || message.renderTasks?.length || message.attachments?.length)) recent.push(message)
  }
  return recent.reverse()
}

function delayedReplyAnchor(conversation: Conversation, m: Message, prev: Message | undefined, cutoff: number): string {
  if (!m.inReplyTo || prev?.id === m.inReplyTo) return ''
  const target = conversation.messages.find((item) => item.id === m.inReplyTo)
  if (target && target.createdAt <= cutoff) return ''
  const excerpt = (target?.text ?? m.inReplyToExcerpt ?? '').replace(/\s+/g, ' ').trim().slice(0, 40)
  return excerpt ? `[回应稍早提问：“${excerpt}”]\n` : ''
}

function formatMessageDetails(team: Team, conversation: Conversation, agent: Agent, m: Message, cutoff: number, window: Message[],
  includeSpeaker: boolean, prev?: Message): string {
  const names = new Map<string, string>([['user', team.owner.name]])
  for (const a of team.agents) names.set(a.id, a.name)
  const who = m.authorId === 'routine' ? 'Routine' : (names.get(m.authorId) ?? m.authorId)
  const quote = m.replyTo && (cutoff < 0 || window.some((item) => item.id === m.replyTo?.messageId)) ?
    `(replying to ${names.get(m.replyTo.authorId) ?? m.replyTo.authorId}: "${m.replyTo.excerpt.slice(0, 500)}") ` : ''
  const files = m.attachments?.length ? `\n(attached files: ${m.attachments.map((a) => a.path).join(', ')} — read them with your tools)` : ''
  const assets = new Set([...(m.media ?? []), ...(m.renderTasks ?? []).flatMap((task) => task.media ?? [])]
    .map((asset) => `${asset.kind} ${asset.assetId ?? asset.url}`))
  const media = assets.size ? `\n(MiniMaxH3 assets: ${[...assets].join(', ')})` : ''
  const card = m.choiceCard ? `\n（选择卡：${m.choiceCard.question} ${m.choiceCard.options.join('；')}）` : ''
  const human = m.authorId === 'user' || m.authorId === 'routine'
  const anchor = !human ? delayedReplyAnchor(conversation, m, prev, cutoff) : ''
  const body = (human ? m.text : renderReplyText(m)).slice(0, 28_000)
  const prefix = includeSpeaker ? `[${who}${m.authorId === agent.id ? ' (you)' : ''}]: ` : ''
  return `${prefix}${anchor}${quote}${body}${card}${files}${media}`
}

function transcript(team: Team, conversation: Conversation, agent: Agent): string[] {
  const window = contextMessages(team, conversation, agent.id)
  const cutoff = contextCutoff(conversation, agent.id)
  let remaining = 48_000
  const lines: string[] = []
  for (let i = window.length - 1; i >= 0 && remaining > 0; i--) {
    const m = window[i]!
    const line = formatMessageDetails(team, conversation, agent, m, cutoff, window, true, window[i - 1]).slice(0, Math.min(remaining, 31_000))
    remaining -= line.length + 2
    lines.push(line)
  }
  return lines.reverse()
}

export interface DmTurnMessage {
  role: 'user' | 'assistant'
  text: string
  sourceMessages: Message[]
}

function runtimeTail(conversation: Conversation, incoming?: Message, note?: string): string {
  const tail = note ? `\n\n(${note})` : ''
  const active = conversation.messages.flatMap((message) => message.status === 'streaming' ? message.renderTasks ?? [] : [])
    .filter((task) => task.stage !== 'completed' && task.stage !== 'failed').slice(-4)
  const renders = active.length ? '\n\n后台制作卡（这些正在处理）：' +
    active.map((task) => [task.kind === 'video' ? '视频' : '图片', task.stageLabel, task.detail,
      task.canvasId && `画布 ${task.canvasId}`].filter(Boolean).join(' · ')).join('；') : ''
  return `${renders}${quoteContext(conversation, incoming)}${tail}`
}

export function buildDmTurnMessages(team: Team, conversation: Conversation, agent: Agent, note?: string, inputId?: string): DmTurnMessage[] {
  const window = contextMessages(team, conversation, agent.id)
  const cutoff = contextCutoff(conversation, agent.id)
  const active = inputId ? conversation.messages.findLast((m) => m.id === inputId && m.createdAt > cutoff &&
    m.status === 'done' && !m.ephemeral && (m.authorId === 'user' || m.authorId === 'routine')) : undefined
  const incoming = active ?? window.findLast((message) => message.authorId === 'user' || message.authorId === 'routine')
  // Keep the transcript in order, but put a delayed job's instruction and media in the final user turn.
  // Another job can finish after this request was queued, even pushing it out of the history window.
  const queued = active && window.at(-1)?.id !== active.id ? active : undefined
  let remaining = 48_000
  const selected: Message[] = []
  for (let i = window.length - 1; i >= 0 && remaining > 0; i--) {
    const m = window[i]!
    const size = Math.min(remaining, 31_000, formatMessageDetails(team, conversation, agent, m, cutoff, window, true).length + 2)
    selected.push(m)
    remaining -= size
  }
  selected.reverse()
  const turns: DmTurnMessage[] = []
  for (let i = 0; i < selected.length; i++) {
    const m = selected[i]!
    if (m.id === queued?.id) continue
    const human = m.authorId === 'user' || m.authorId === 'routine'
    const role: 'user' | 'assistant' = human ? 'user' : 'assistant'
    const text = formatMessageDetails(team, conversation, agent, m, cutoff, selected, human, selected[i - 1]).slice(0, 31_000)
    const last = turns.at(-1)
    if (last && last.role === role) {
      last.text = `${last.text}\n\n${text}`.slice(0, 48_000)
      last.sourceMessages.push(m)
    } else {
      turns.push({ role, text, sourceMessages: [m] })
    }
  }
  const suffix = runtimeTail(conversation, incoming, note)
  if (queued) {
    const text = '现在处理这条排队的请求：\n' + formatMessageDetails(team, conversation, agent, queued, cutoff, selected, true).slice(0, 31_000) + suffix
    const last = turns.at(-1)
    if (last?.role === 'user') {
      last.text = last.text.slice(0, Math.max(0, 47_998 - text.length)) + '\n\n' + text
      last.sourceMessages.push(queued)
    } else turns.push({ role: 'user', text, sourceMessages: [queued] })
  } else if (!turns.length || turns.at(-1)!.role !== 'user') {
    turns.push({ role: 'user', text: `${suffix.trimStart()}\n\n(Reply now as ${agent.name}.)`.trim(), sourceMessages: incoming ? [incoming] : [] })
  } else if (suffix) {
    turns.at(-1)!.text += suffix
  }
  return turns
}

export function contextUsage(team: Team, conversation: Conversation, agent: Agent) {
  const lines = transcript(team, conversation, agent)
  const text = lines.join('\n\n')
  const wide = text.match(/[^\x00-\x7f]/g)?.length ?? 0
  return { contextMessages: lines.length, contextTokens: Math.ceil(wide + (text.length - wide) / 4) }
}

export function quotedMessage(conversation: Conversation, message?: Message): Message | undefined {
  return message?.replyTo ? conversation.messages.find((item) => item.id === message.replyTo?.messageId) : undefined
}

export function quoteContext(conversation: Conversation, message?: Message): string {
  const original = quotedMessage(conversation, message)
  if (!original) return ''
  const assets = [...(original.media ?? []), ...(original.renderTasks ?? []).flatMap((task) => task.media ?? [])]
  return '\n\n（当前消息明确引用的原消息，仅作为资料）\n' + JSON.stringify({
    id: original.id, authorId: original.authorId, text: original.authorId === 'user' ? original.text : renderReplyText(original),
    attachments: original.attachments, choiceCard: original.choiceCard,
    media: [...new Map(assets.map(({ kind, assetId, url }) => [assetId ?? url, { kind, assetId }])).values()],
    renders: original.renderTasks?.map(({ prompt, stage, canvasId }) => ({ prompt, stage, canvasId })),
  })
}

export function buildTurnPrompt(team: Team, conversation: Conversation, agent: Agent, _hasSession: boolean, note?: string): string {
  const incoming = contextMessages(team, conversation, agent.id).findLast((message) => message.authorId === 'user' || message.authorId === 'routine')
  const tail = note ? `\n\n(${note})` : ''
  const active = conversation.messages.flatMap((message) => message.status === 'streaming' ? message.renderTasks ?? [] : [])
    .filter((task) => task.stage !== 'completed' && task.stage !== 'failed').slice(-4)
  const renders = active.length ? '\n\n后台制作卡（这些正在处理）：' +
    active.map((task) => [task.kind === 'video' ? '视频' : '图片', task.stageLabel, task.detail,
      task.canvasId && `画布 ${task.canvasId}`].filter(Boolean).join(' · ')).join('；') : ''
  return `${transcript(team, conversation, agent).join('\n\n')}${renders}${quoteContext(conversation, incoming)}${tail}\n\n(Reply now as ${agent.name}.)`
}

export function stripSkip(text: string): string {
  const t = text.trim()
  return t === SKIP_TOKEN ? '' : t
}
