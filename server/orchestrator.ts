import { DEEPSEEK_PROVIDER, REACTION_EMOJIS } from '../shared/catalog.js'
import { renderReplyText, renderReplyWarnings } from '../shared/render-reply.js'
import { createHash, randomUUID } from 'node:crypto'
import { runAgentTurn, type TurnResult } from './agent.js'
import { needsApproval, reviewByRules, type Approvals } from './approvals.js'
import { stripToolMarkup } from './tool-markup.js'
import { BUBBLE_CLOSE, BUBBLE_OPEN, splitBubbleReply } from './bubbles.js'
import { choiceInstructions, CHOICES_OPEN, splitChoiceReply } from './choices.js'
import { emit } from './events.js'
import { collectAttachments } from './files.js'
import { summarizeHandoff } from './handoff-summary.js'
import { clipMemoryHeadAndTail, type Memory } from './memory.js'
import { getMiniMaxJob, type MiniMaxJobInput } from './minimax-bridge.js'
import { findMentions } from './mentions.js'
import { contextCutoff, contextMessages, devilReplyRule, needsWebVerification, skillQuota, skillsFor, SKIP_TOKEN, stripSkip } from './prompt.js'
import { requestOpenAiText } from './providers/openai.js'
import { routeSpeakers, type RouteMode } from './router.js'
import { planRoutine, resemblesRoutineRequest } from './routine-request.js'
import { localRoutineDate, parseRoutineSchedule, routineEnabled, routineText } from './routine-schedule.js'
import type { NewBotRoutine, RoutinePatch } from './routines.js'
import type { Store } from './store.js'
import { summarizeUsage } from './usage.js'
import { voiceResultMessageId, voiceWriteId, type VoiceTurnContext } from './voice-records.js'
import { namedVoiceTask, voiceBrief, voiceDispatchIntent, voiceGreeting, voicePermitsTeamTool, voiceProgressQuestion, voiceStopRequest, voiceTaskClaim,
  voiceTopicKey, voiceTopicWords, voiceWorkClaim } from './voice-language.js'
import type { VoiceReceipt, VoiceRound } from '../shared/voice.js'
import type { Agent, Attachment, Conversation, DirectorInput, Message, RenderTask, Routine, Team, TurnOptions } from '../shared/types.js'

interface RoundState {
  running: boolean
  abort: AbortController | null
  activeAgentId?: string
  activeMessageId?: string
  liveWork?: WorkProgress
  steeringQueue: { message: Message; forced?: Agent[]; note?: string; options: TurnOptions; interrupt?: boolean; depth?: number; handoffRequest?: string; complete?: (text: string) => void }[]
}

interface WorkProgress {
  workerId: string
  workerName: string
  taskExcerpt: string
  startedAt: number
  recentActivity: string[]
}

interface BackgroundWork extends WorkProgress {
  id: string
  source: 'voice'
  requestAt: number
  status: 'running' | 'cancelled'
  abort: AbortController
}

interface CompletedWork {
  completedAt: number
  requestAt: number
  workerId: string
  workerName: string
  taskExcerpt: string
  summary: string
  messageId: string
  threadId?: string
}

interface ActiveHandoff {
  relayId: string
  threadId: string
  target: string
  workerId: string
  taskExcerpt: string
  startedAt: number
  requestId?: string
  cancelled?: boolean
  onCancel?: () => void
}

function redirectCommand(text: string): string {
  return text.trim().replace(/^(?:(?:等等|等一下|wait)[，,。！!\s]+)?(?:请\s*)?/iu, '')
}

function isStopOnly(text: string): boolean {
  return voiceStopRequest(text) || /^(?:先停(?:一下)?|停一下|停掉|停止|取消|算了|别做(?:了)?|stop|cancel)(?:\s*(?:刚才的?|前面的?|当前的?|这个|本次)?(?:任务|工作))?[\p{P}\s]*$/iu.test(redirectCommand(text))
}

export function isRedirect(text: string): boolean {
  return isStopOnly(text) || /^(?:先停|停一下|停掉|停止|取消(?:刚才|前面|当前|这个|任务|本次|[，,。！!\s])|算了|别做|把.{1,32}(?:改成|换成|缩到|收窄到|先停)|换成|重新(?:来|做|查|开始)|改成|不要这个|stop\b|cancel\b|instead\b|start over\b)/iu.test(redirectCommand(text))
}

function readQuickReply(answer: string): { reply: string; queueTask: boolean } {
  const text = answer.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/iu, '$1').trim()
  try {
    const result = JSON.parse(text) as { reply?: unknown; queueTask?: unknown } | null
    if (typeof result?.reply === 'string' && result.reply.trim() && typeof result.queueTask === 'boolean') {
      return { reply: result.reply.trim(), queueTask: result.queueTask }
    }
  } catch {
    // Compatible providers can return plain chat text.
  }
  return { reply: text, queueTask: false }
}

export function voiceChatMode(text: string): 'chat' | 'work' {
  if (voiceProgressQuestion(text)) return 'chat'
  if (needsWebVerification(text) || text.length > 220 || voiceDispatchIntent(text) || resemblesRoutineRequest(text) || voicePermitsTeamTool(text, 'ManageRoutine') || isRedirect(text) ||
      /队友|同事|侧栏小组|部门|同组|(?:哪个|哪些|几个)小组|小组成员|谁(?:有空|在忙|空闲)/u.test(text) ||
      /(?:(?:帮我|替我)(?!想|起|取)|安排|派给|派活|发给|建(?:立|个|群)|(?:创建|新建|拉).{0,18}群|交给|打开|运行|出图|生成|画一|制作|下载|上传|安装|保存|记住|记在|记到|记录到|删除|修改|整理|搜|检索|查|查询|联网|分析|推导|实时|最新|天气|股价|提醒|定时|任务进展|\b(?:search|create|send|remind|delegate|schedule|build|download|run|save)\b)/iu.test(text)) return 'work'
  return 'chat'
}

/**
 * Decide who speaks first for an owner message without the router (DMs, mentions, the
 * non-smart group modes). Returns null when the smart router should decide. Exported for tests.
 */
export function initialQueue(team: Team, conversation: Conversation, userText: string): Agent[] | null {
  const members = team.agents.filter((a) => conversation.memberIds.includes(a.id))
  if (conversation.kind === 'dm') return members
  const mentioned = findMentions(userText, members)
  if (mentioned.length > 0) return mentioned
  const unmuted = members.filter((a) => !a.muted)
  const groupMode = conversation.groupMode ?? team.settings.groupMode
  const key = invokedSkill(team, userText)?.id
  if (key === 'quick-image') {
    const producer = unmuted.find((a) => a.tools.includes('MiniMaxDirector') || a.tools.includes('MiniMaxGenerate'))
    if (producer) return [producer]
  }
  if (key === 'daily-brief') {
    const researcher = unmuted.find((a) => a.webSearch || a.tools.includes('WebSearch'))
    if (researcher) return [researcher]
  }
  if (groupMode === 'mentions-only') return unmuted.slice(0, 1)
  if (groupMode === 'everyone') return unmuted
  return null
}

function invokedSkill(team: Team, text: string) {
  const tokens = /`{3}[\s\S]*?(?:\x60{3}|$)|\x60[^\x60\n]*\x60|(^|[\s，。；、！？：（(])\/([\p{L}\p{N}_-]+)(?=$|[\s，。；、！？：）),.!?:;])/gu
  for (const match of text.matchAll(tokens)) {
    const spelling = match[2]
    if (!spelling) continue
    const id = Object.hasOwn(team.skills, spelling) ? spelling : Object.keys(team.skills).find((key) => team.skills[key]?.name === spelling)
    const skill = id ? team.skills[id] : undefined
    if (id && skill) return { id, skill, match }
  }
  return undefined
}

function isRenderPromptQuestion(text: string): boolean {
  return text.length <= 100 && /提示词|生图词|prompt/iu.test(text) &&
    /这张|那张|刚(?:才|刚)|上面|上一张|这幅|那幅|原(?:文|样)|用的|写的/u.test(text) &&
    /什么|哪[条个段]|看看|发|贴|给我|原文|原样/u.test(text) &&
    !/重新|改写|润色|优化|再画|顺便|同时|然后/u.test(text)
}

async function lookupRenderPrompt(team: Team, conversation: Conversation, agent: Agent, incoming: Message, signal: AbortSignal): Promise<string> {
  const cutoff = contextCutoff(conversation, agent.id)
  const index = conversation.messages.findIndex((item) => item.id === incoming.id)
  const history = conversation.messages.slice(0, Math.max(0, index))
  const candidates = incoming.replyTo ? history.filter((item) => item.id === incoming.replyTo?.messageId)
    : history.filter((item) => item.authorId === agent.id)
  for (const item of candidates.reverse()) {
    if (item.createdAt <= cutoff) continue
    const task = item.renderTasks?.findLast((entry) => entry.stage === 'completed' && !!entry.media)
    const asset = item.media?.at(-1) ?? task?.media
    if (!asset) continue
    let submitted: string | undefined
    if (asset.jobId) {
      const job = await getMiniMaxJob(asset.jobId, team.settings, AbortSignal.any([signal, AbortSignal.timeout(2500)])).catch(() => undefined)
      const prompt = job?.input?.prompt
      if (typeof prompt === 'string' && prompt.trim()) submitted = prompt.trim()
    }
    const saved = submitted || asset.prompt?.trim() || task?.prompt.trim()
    if (!saved) return '这张图的记录里没有保存提示词。'
    const directorBrief = !submitted && !!(task?.canvasId || task?.request)
    return (directorBrief ? '这张图保存的是发给导演的制作指令：' : '这张图记录的提示词是：') + '\n\n' + saved
  }
  return '这轮聊天里没找到能对应上的成品记录。告诉我是第几张，或者把那张图发回来。'
}

/** Expand only the first explicit skill command in this turn. */
export function expandSkills(team: Team, text: string): string {
  const invoked = invokedSkill(team, text)
  if (!invoked) return text
  const { skill, match } = invoked
  const start = match.index ?? 0
  return text.slice(0, start) + (match[1] ?? '') + '[Skill "' + skill.name + '": ' + skill.body.trim() + ']' + text.slice(start + match[0].length)
}

const BUILD_NOTE = 'Dispatcher: the boss asked for something to be made. Build it now with your tools, then reply with the full path and one or two sentences. No plans, no options, no questions.'
const ROUTINE_NOTE = 'This is a scheduled routine, not a live chat. Do the job fully with your tools, then post the result here. If a source is unavailable, say so instead of guessing.'
const HANDOFF_WAIT_MS = 12_000

function handoffResultSummary(text?: string): string {
  if (text && /零新增.{0,12}(?:一手|证据)|没(?:有|拿到|找到).{0,12}新.{0,12}(?:证据|实测)/u.test(text)) {
    return '后台已回报，这轮没有拿到新的一手证据。'
  }
  const conclusion = text && voiceBrief(text)
  if (!conclusion || voiceTaskClaim(conclusion)) return '后台已回报，原结果在记录里。'
  if (/^[\d一二三四五六七八九十零百千万]+[。．.]?$/u.test(conclusion)) return '查完了，答案是' + conclusion.replace(/[。．.]$/u, '') + '。'
  return conclusion
}

interface VoiceTaskStatus {
  at: number
  subject: string
  reply: string
  completed?: boolean
}

export interface PostOptions extends TurnOptions {
  messageId?: string
  attachments?: Attachment[]
  replyTo?: Message['replyTo']
  /** Author id; defaults to the owner. Routines post as 'routine'. */
  authorId?: string
  routineId?: string
  /** Skip routing and make exactly these employees reply. */
  forced?: Agent[]
  note?: string
  depth?: number
  handoffRequest?: string
  complete?: (text: string) => void
}

export class Orchestrator {
  private readonly rounds = new Map<string, RoundState>()
  private readonly backgroundTasks = new Map<string, Map<string, BackgroundWork>>()
  private readonly recentCompleted = new Map<string, CompletedWork[]>()
  private readonly handoffs = new Map<string, Set<ActiveHandoff>>()
  private readonly chatReplies = new Map<string, { tail: Promise<void>; abort: AbortController }>()

  constructor(
    private readonly getTeam: () => Team,
    private readonly store: Store,
    private readonly approvals: Approvals,
    private readonly memory: Memory,
    /** Whether a file path may be shown in the chat (inside the workspace, an employee folder, or uploads). */
    private readonly allowedFile: (p: string) => boolean,
    private readonly actions?: {
      createBot?: (input: unknown) => Agent
      listRoutines?: () => Routine[]
      createRoutine?: (input: NewBotRoutine) => Routine
      updateRoutine?: (id: string, patch: RoutinePatch) => Routine | undefined
      deleteRoutine?: (id: string) => boolean
      voiceHistory?: (conversation: Conversation) => Message[]
      isWorking?: (agentId: string) => boolean
      stopRenders?: (conversationId: string) => void
      liveRenders?: (conversationId: string) => RenderTask[]
      announceWhenIdle?: (conversationId: string, text: string) => void
      quickAckDelayMs?: number
      setRenderBubble?: (messageId: string, text: string) => void
      director?: (conversation: Conversation, input: DirectorInput, agentId: string, voice?: VoiceTurnContext) => Message
      generate?: (conversation: Conversation, input: MiniMaxJobInput, agentId: string, incoming: Message, voice?: VoiceTurnContext) => Message
    },
  ) {}

  isBusy(conversationId: string): boolean {
    return !!this.rounds.get(conversationId)?.running ||
      [...(this.backgroundTasks.get(conversationId)?.values() ?? [])].some((task) => task.status === 'running')
  }

  busyIds(): string[] {
    return [...new Set([...this.rounds.keys(), ...this.backgroundTasks.keys()])].filter((id) => this.isBusy(id))
  }

  liveTaskSnapshot(conversationId: string, agentId: string) {
    const now = Date.now()
    const conversation = this.store.get(conversationId)
    const cutoff = conversation ? contextCutoff(conversation, agentId) : now
    const round = this.rounds.get(conversationId)
    const handoffs = [...(this.handoffs.get(conversationId) ?? [])].filter((task) => !task.cancelled).map((task) => {
      const target = this.rounds.get(task.threadId)
      const working = !!task.requestId && target?.activeMessageId === task.requestId
      const work = working ? target?.liveWork : undefined
      const queued = target?.steeringQueue.some(({ message }) => message.id === task.requestId)
      const reported = this.store.get(task.threadId)?.messages.some((message) =>
        message.handoffSourceId === task.requestId && message.status === 'done')
      return { workerId: task.workerId, target: task.target, taskExcerpt: task.taskExcerpt, startedAt: task.startedAt,
        stage: working ? '处理中' : queued ? '排队等待处理' : reported ? '已回报' : '已接单',
        recentActivity: [...(work?.recentActivity ?? [])], elapsedSec: Math.max(0, Math.floor((now - (work?.startedAt ?? task.startedAt)) / 1000)) }
    })
    const renderTasks = [...(conversation?.messages.flatMap((message) => message.renderTasks ?? []) ?? []),
      ...(this.actions?.liveRenders?.(conversationId) ?? [])]
    const renders = [...new Map(renderTasks.map((task) => [task.id, task])).values()]
      .filter((task) => task.stage !== 'completed' && task.stage !== 'failed').slice(-4)
      .map(({ agentId: workerId, kind, stage, stageLabel, progress, startedAt, prompt, canvasId, detail }) =>
        ({ workerId, kind, stage, stageLabel, progress, startedAt, canvasId, detail, taskExcerpt: prompt.slice(0, 160) }))
    const backgroundTasks = [...(this.backgroundTasks.get(conversationId)?.values() ?? [])]
      .filter((task) => task.status === 'running' && task.requestAt > cutoff)
      .map(({ abort: _abort, requestAt: _requestAt, ...task }) => ({ ...task, recentActivity: [...task.recentActivity] }))
    const recentCompleted = (this.recentCompleted.get(conversationId) ?? [])
      .filter((item) => item.completedAt > now - 300_000 && item.requestAt > cutoff &&
        (item.threadId ? this.store.get(item.threadId) : conversation)?.messages.some((message) => message.id === item.messageId))
      .map((item) => ({ ...item }))
    const work = round?.liveWork
    return { running: !!round?.running, work: work && { ...work, recentActivity: [...work.recentActivity] },
      handoffs, renders, backgroundTasks, recentCompleted }
  }

  private hasActiveWork(snapshot: ReturnType<Orchestrator['liveTaskSnapshot']>): boolean {
    return snapshot.running || !!(snapshot.backgroundTasks.length || snapshot.handoffs.length || snapshot.renders.length)
  }

  private rememberCompleted(conversationId: string, work: Omit<CompletedWork, 'completedAt'>): void {
    const now = Date.now()
    for (const [id, list] of this.recentCompleted) {
      const recent = list.filter((item) => item.completedAt > now - 300_000)
      if (recent.length) this.recentCompleted.set(id, recent)
      else this.recentCompleted.delete(id)
    }
    const list = this.recentCompleted.get(conversationId) ?? []
    this.recentCompleted.set(conversationId, [...list.slice(-7), { ...work, completedAt: now }])
  }

  private cancelBackground(conversationId: string, workerId?: string): boolean {
    const tasks = [...(this.backgroundTasks.get(conversationId)?.values() ?? [])]
      .filter((task) => task.status === 'running' && (!workerId || task.workerId === workerId))
    for (const task of tasks) {
      task.status = 'cancelled'
      task.abort.abort()
    }
    return !!tasks.length
  }

  private listBots(selfId: string): string {
    const waiting = new Set(this.approvals.list().map((item) => item.agentId))
    const working = new Set([...this.rounds.values()].flatMap((round) => [
      round.activeAgentId, ...round.steeringQueue.flatMap((job) => job.forced?.map((agent) => agent.id) ?? []),
    ]))
    for (const tasks of this.backgroundTasks.values()) {
      for (const task of tasks.values()) if (task.status === 'running') working.add(task.workerId)
    }
    const team = this.getTeam()
    return JSON.stringify({
      selfId,
      departments: team.departments ?? [],
      bots: team.agents.map(({ id, name, department }) => ({
        id, name, department: department ?? null,
        status: waiting.has(id) ? '等待确认' : working.has(id) || this.actions?.isWorking?.(id) ? '处理中' : '空闲',
      })),
    })
  }

  async welcome(agent: Agent): Promise<void> {
    const conversationId = `dm-${agent.id}`
    const conversation = this.store.get(conversationId)
    if (!conversation || conversation.messages.length) return
    const team = this.getTeam()
    const provider = team.providers[agent.provider]
    const message: Message = {
      id: randomUUID(), conversationId, authorId: agent.id, text: '', status: 'streaming',
      createdAt: this.store.nextMessageAt(conversationId), activity: ['正在准备开场'],
    }
    this.store.addMessage(conversationId, message)
    emit({ type: 'message:start', message })

    let opening: Pick<Message, 'text' | 'choiceCard'> = {
      text: `你好，我是${agent.name}。${agent.name === agent.role ? '可以直接把你想处理的事发给我。' : `我可以帮你处理${agent.role}相关的事。`}`,
      choiceCard: { question: '想先从哪件事开始？', options: ['介绍一下你能帮什么', '帮我拆解手头的任务', '我有一个具体问题'] },
    }
    if (provider?.kind === 'openai') {
      try {
        const reply = await requestOpenAiText(provider, agent.model,
          `你正在首次与用户见面。用自然的口吻简短介绍自己的职责，再给出 2 到 4 个符合职责、可以立即开始的选项。不要声称执行过任何工作。${choiceInstructions}`,
          JSON.stringify({ name: agent.name, role: agent.role, scope: agent.scope, language: team.settings.language }), AbortSignal.timeout(8000))
        const customized = splitChoiceReply(reply)
        if (customized.text && customized.text.length <= 300 && customized.choiceCard) opening = customized
      } catch {
        // A provider outage must not leave a newly created conversation empty.
      }
    }
    const ready = this.store.updateMessage(conversationId, message.id, { ...opening, status: 'done' })
    if (ready) emit({ type: 'message:done', message: ready })
  }

  /** Post a message and start (or queue) a round of replies. */
  post(conversationId: string, text: string, opts: PostOptions = {}): Message {
    const conversation = this.store.get(conversationId)
    if (!conversation) throw new Error(`unknown conversation ${conversationId}`)
    const existing = opts.messageId && conversation.messages.find((m) => m.id === opts.messageId)
    if (existing) return existing
    const message: Message = {
      id: opts.messageId ?? randomUUID(),
      conversationId,
      authorId: opts.authorId ?? 'user',
      ...(opts.routineId ? { routineId: opts.routineId } : {}),
      text,
      ...(opts.webSearch !== undefined || opts.thinking !== undefined ? { turnOptions: { webSearch: opts.webSearch, thinking: opts.thinking } } : {}),
      createdAt: this.store.nextMessageAt(conversationId),
      status: 'done',
      ...(opts.attachments?.length ? { attachments: opts.attachments } : {}),
      ...(opts.replyTo ? { replyTo: opts.replyTo } : {}),
    }
    this.store.addMessage(conversationId, message, !!opts.messageId)
    emit({ type: 'message:done', message })

    const state = this.state(conversationId)
    const job = { message, forced: opts.forced, note: opts.note, depth: opts.depth, handoffRequest: opts.handoffRequest,
      complete: opts.complete, options: { webSearch: opts.webSearch, thinking: opts.thinking } }
    const userJob = message.authorId === 'user' && !job.forced
    if (conversation.kind === 'dm' && userJob && !message.attachments?.length &&
      this.replyAlongsideWork(conversation, job, state)) return message
    if (userJob && isRedirect(text) && (state.running || conversation.kind === 'dm')) {
      this.cancelCurrentWork(conversationId, state)
      const redirect = { ...job, interrupt: true }
      if (state.running) state.steeringQueue.unshift(redirect)
      else void this.runRound(conversationId, redirect)
    } else if (state.running) state.steeringQueue.push(job)
    else void this.runRound(conversationId, job)
    return message
  }

  regenerate(conversationId: string, message: Message, agent: Agent): void {
    void this.runRound(conversationId, { message, forced: [agent], options: message.turnOptions ?? {}, note: '为用户的最新一条请求重新生成一份独立回答。' })
  }

  /** Run a routine: post its instruction as a routine message and make its owner reply. */
  async runRoutine(routine: Routine): Promise<{ messageId?: string }> {
    const team = this.getTeam()
    const agent = team.agents.find((a) => a.id === routine.agentId)
    if (!agent) throw new Error(`employee ${routine.agentId} no longer exists`)
    const conversation = this.store.get(routine.conversationId)
    if (!conversation) throw new Error(`conversation ${routine.conversationId} no longer exists`)
    if (!conversation.memberIds.includes(agent.id)) throw new Error(`${agent.name} is not in that conversation`)
    const before = conversation.messages.length
    const trigger = this.post(routine.conversationId, `⏰ ${routine.name}\n${routine.instruction}`, { authorId: 'routine', routineId: routine.id, forced: [agent], note: ROUTINE_NOTE })
    await this.waitForIdle(routine.conversationId)
    const reply = this.store.get(routine.conversationId)?.messages.slice(before + 1).find((m) => m.authorId === agent.id)
    if (!reply) return {}
    if (reply.status === 'error') throw new Error(reply.text.replace(/^⚠️\s*/, ''))
    void trigger
    return { messageId: reply.id }
  }

  stop(conversationId: string): void {
    this.chatReplies.get(conversationId)?.abort.abort()
    this.cancelHandoffs(conversationId)
    this.cancelBackground(conversationId)
    this.actions?.stopRenders?.(conversationId)
    this.recentCompleted.delete(conversationId)
    const state = this.rounds.get(conversationId)
    if (!state) return
    for (const pending of state.steeringQueue) pending.complete?.('')
    state.steeringQueue = []
    state.abort?.abort()
  }

  private cancelHandoffs(conversationId: string): boolean {
    const tasks = this.handoffs.get(conversationId)
    if (!tasks?.size) return false
    for (const task of [...tasks]) {
      task.cancelled = true
      task.onCancel?.()
      tasks.delete(task)
      const round = this.rounds.get(task.threadId)
      if (task.requestId && round?.activeMessageId === task.requestId) round.abort?.abort('handoff-stopped')
      else if (round) {
        const queued = round.steeringQueue.find((item) => item.message.id === task.requestId)
        if (queued) {
          round.steeringQueue = round.steeringQueue.filter((item) => item !== queued)
          queued.complete?.('')
        }
      }
    }
    if (!tasks.size) this.handoffs.delete(conversationId)
    return true
  }

  private cancelCurrentWork(conversationId: string, state = this.rounds.get(conversationId)): void {
    this.chatReplies.get(conversationId)?.abort.abort()
    if (state) {
      const superseded = state.steeringQueue.filter((entry) => entry.message.authorId === 'user' && !entry.forced)
      state.steeringQueue = state.steeringQueue.filter((entry) => !superseded.includes(entry))
      for (const entry of superseded) entry.complete?.('')
    }
    this.cancelHandoffs(conversationId)
    this.cancelBackground(conversationId)
    state?.abort?.abort('redirect')
    this.actions?.stopRenders?.(conversationId)
  }

  private replyAlongsideWork(conversation: Conversation, job: RoundState['steeringQueue'][number], round: RoundState): boolean {
    const incoming = job.message
    const team = this.getTeam()
    const id = conversation.id
    const agent = team.agents.find((item) => item.id !== 'user' && conversation.memberIds.includes(item.id))
    if (!agent) return false
    const status = () => this.liveTaskSnapshot(id, agent.id)
    const background = status()
    const agentBusy = background.running || background.backgroundTasks.length > 0 || background.handoffs.length > 0
    const canStopRender = background.renders.length > 0 && isStopOnly(incoming.text)
    const asksAboutCompleted = !background.renders.length && background.recentCompleted.length > 0 && voiceProgressQuestion(incoming.text)
    if (!agentBusy && !canStopRender && !asksAboutCompleted) return false
    if (isRedirect(incoming.text)) {
      if (!isStopOnly(incoming.text)) return false
      this.cancelCurrentWork(id, round)
      const stopped = background.renders.length && this.actions?.stopRenders
        ? '已停下当前任务。工作台已接单的制作可能仍在运行。' : '已停下当前任务。'
      this.postQuickReply(id, agent, incoming, stopped)
      return true
    }
    if (resemblesRoutineRequest(incoming.text)) return false

    const provider = team.providers[agent.provider]
    const previous = this.chatReplies.get(id)
    const abort = previous && !previous.abort.signal.aborted ? previous.abort : new AbortController()
    const tail = (abort === previous?.abort ? previous.tail : Promise.resolve()).then(async () => {
      if (abort.signal.aborted) return
      const current = this.store.get(id)
      if (!current) return
      const incomingIndex = current.messages.findIndex((message) => message.id === incoming.id)
      if (incomingIndex < 0) return
      const history = contextMessages(team, this.snapshot({ ...current,
        messages: current.messages.filter((message) => message.createdAt < incoming.createdAt) }), agent.id, 6, true)
        .filter((message) => message.createdAt < incoming.createdAt)
        .map((message) => ({ speaker: message.authorId === 'user' ? team.owner.name :
          team.agents.find((item) => item.id === message.authorId)?.name ?? '同事', text: message.text.slice(0, 400) }))
      const input = JSON.stringify({ userMessage: incoming.text, liveTaskStatus: status(), recentChat: history })
      const memory = clipMemoryHeadAndTail(this.memory.read(agent.id), 800)
      const answer = provider?.kind === 'openai' ? await requestOpenAiText(provider, agent.model,
        `你是${agent.name}，职责是${agent.role}。${agent.personality.slice(0, 400)}${memory ? "\n长期记忆\n" + memory : ""}
像微信里熟人聊天，松弛说人话，一两句接住对方眼下这句，表情、吐槽和闲聊自然接梗，别用客服套话。${agent.devil ? devilReplyRule : ''}
只根据实时快照说明后台进度，不能编造。
用户明确要求执行新任务、拉取素材或用工具核实实际产出时，将 queueTask 设为 true，并说明手头任务完成后接着做。
只输出 JSON 对象 {"reply":"回复正文","queueTask":false}。`,
        input, AbortSignal.any([abort.signal, AbortSignal.timeout(1800)])).catch(() => '') : ''
      if (abort.signal.aborted) return
      const { reply, queueTask } = readQuickReply(answer)
      const snapshot = status()
      const text = stripSkip(stripToolMarkup(splitChoiceReply(splitBubbleReply(reply).text).text))
      const progress = voiceProgressQuestion(incoming.text)
      const queueFallback = !text && !progress && voiceChatMode(incoming.text) === 'work'
      const fallback = queueFallback ? (this.hasActiveWork(snapshot) ? '收到，手头这项结束就接着处理。' : '收到，我开始处理。') :
        this.progressFromSnapshot(snapshot, incoming.text) ??
          (this.hasActiveWork(snapshot) ? '我在，手头这项还在继续。' : '我在，刚才这句暂时没拿到可用回复。')
      if (!this.postQuickReply(id, agent, incoming, text || fallback) || !(text ? queueTask : queueFallback)) return
      const state = this.state(id)
      state.steeringQueue.push(job)
      this.drainQueue(id, state)
    }).catch((error) => console.error('[quick-reply] 无法发送并行回复', error)).finally(() => {
      if (this.chatReplies.get(id)?.tail === tail) this.chatReplies.delete(id)
    })
    this.chatReplies.set(id, { tail, abort })
    return true
  }

  private postQuickReply(conversationId: string, agent: Agent, incoming: Message, text: string): boolean {
    const current = this.store.get(conversationId)
    if (!current || incoming.createdAt <= contextCutoff(current, agent.id) ||
      !current.messages.some((message) => message.id === incoming.id) || !this.getTeam().agents.some((item) => item.id === agent.id)) return false
    const message: Message = {
      id: randomUUID(), conversationId, authorId: agent.id, text, status: 'done',
      ephemeral: true, inReplyTo: incoming.id, inReplyToExcerpt: incoming.text.replace(/\s+/g, ' ').trim().slice(0, 80),
      createdAt: this.store.nextMessageAt(conversationId),
    }
    this.store.addMessage(conversationId, message)
    emit({ type: 'message:done', message })
    return true
  }

  private recordMemory(agentId: string, conversationName: string, reply: Message, incoming: Message): void {
    try {
      this.memory.ensure(agentId)
      this.memory.record(agentId, conversationName, reply, incoming)
    }
    catch (error) { console.error('[bot-memory] 无法追加日志', error) }
  }

  private async scheduleFromChat(conversation: Conversation, incoming: Message, members: Agent[], signal: AbortSignal,
    voice?: VoiceTurnContext, reply?: (text: string) => void): Promise<boolean> {
    if (!this.actions?.createRoutine || incoming.authorId !== 'user' || conversation.kind === 'bot_dm' || !incoming.text.trim()) return false
    const mentioned = findMentions(incoming.text, members)
    const author = mentioned[0] ?? members.find((agent) => agent.isPrimary && !agent.muted) ?? members.find((agent) => !agent.muted)
    if (!author) return false
    const cutoff = contextCutoff(conversation, author.id)
    if (incoming.createdAt <= cutoff) return false
    const previous = conversation.messages.findLast((message) => message.createdAt < incoming.createdAt &&
      message.createdAt > cutoff && message.status === 'done' && !!message.text)
    const clarification = voice?.clarificationFor ?? (previous?.authorId === author.id ? previous.routineClarificationFor : undefined)
    const source = clarification ?
      conversation.messages.find((message) => message.id === clarification &&
        message.authorId === 'user' && message.createdAt > cutoff) : undefined
    if (!source && !resemblesRoutineRequest(incoming.text)) return false
    const request = source ? conversation.messages.filter((message) => message.authorId === 'user' &&
      message.createdAt >= source.createdAt && message.createdAt <= incoming.createdAt).slice(-6).map((message) => message.text).join('\n用户补充：')
      : incoming.text
    const team = this.getTeam()
    const plan = await planRoutine(team.providers[author.provider], author.model, request.slice(0, 8000), members, author.id, signal, !!voice)
    if (plan.kind === 'none') return false
    const live = this.store.get(conversation.id)
    if (!live || !(voice ? voice.valid() : live.messages.some((message) => message.id === incoming.id)) || signal.aborted || incoming.createdAt <= contextCutoff(live, author.id) ||
      !this.getTeam().agents.some((agent) => agent.id === author.id)) return false
    if (plan.kind === 'clarify') {
      voice?.clarify(source?.id ?? incoming.id)
      reply?.(plan.question)
      return true
    }
    if (!live.memberIds.includes(plan.agentId) || !this.getTeam().agents.some((agent) => agent.id === plan.agentId)) {
      return false
    }
    const key = JSON.stringify([live.id, request.normalize('NFKC').replace(/\s+/g, '').replace(/[。！!]+$/u, ''),
      plan.agentId, plan.cron, plan.runAt === undefined ? null : Math.floor(plan.runAt / 60_000)])
    const id = 'bot-' + createHash('sha256').update(key).digest('hex').slice(0, 32)
    try {
      const { kind: _kind, continueChat, ...spec } = plan
      if (voice && !voice.known(id)) voice.receipt({ id, kind: 'routine', label: spec.name, status: 'unconfirmed', routineId: id })
      const routine = this.actions.createRoutine({ ...spec, id, conversationId: live.id, createdByBotId: author.id })
      voice?.receipt({ id, kind: 'routine', label: routine.name, status: 'scheduled', routineId: routine.id,
        nextRunAt: routine.nextRunAt, timeZone: routine.timeZone })
      const date = routine.nextRunAt && new Intl.DateTimeFormat('zh-CN', {
        timeZone: routine.timeZone, month: 'long', day: 'numeric', hour: 'numeric', minute: 'numeric',
      }).format(routine.nextRunAt)
      const text = `已安排「${routine.name}」${date ? '，下次在' + date + '执行' : ''}。`
      if (voice) reply?.(text)
      else {
        const message: Message = { id: randomUUID(), conversationId: live.id, authorId: author.id,
          text, createdAt: this.store.nextMessageAt(live.id), status: 'done' }
        this.store.addMessage(live.id, message)
        emit({ type: 'message:done', message })
        try { this.memory.record(author.id, live.name, message, incoming) }
        catch (error) { console.error('[bot-memory] 无法追加日志', error) }
      }
      return !continueChat
    } catch (error) {
      console.error('[routine] 无法保存聊天任务', error)
      if (voice) { reply?.('定时任务的写入结果待确认。'); return true }
      return false
    }
  }

  async runVoice(conversationId: string, agent: Agent, round: VoiceRound, voice: VoiceTurnContext, signal: AbortSignal): Promise<string> {
    const current = this.store.get(conversationId)
    const incoming = voice.history.find((m) => m.id === round.id)
    if (!current || !incoming || !voice.valid() || incoming.createdAt <= contextCutoff(current, agent.id)) return ''
    const text = await this.respondToVoice(current, agent, round, incoming, voice, signal)
    if (text && !signal.aborted && this.voiceDestination(current.id, agent.id, incoming, voice)) {
      this.recordMemory(agent.id, current.name, { ...incoming, id: incoming.id + '-reply', authorId: agent.id,
        text: '[语音] ' + text }, incoming)
    }
    return text
  }

  private async respondToVoice(current: Conversation, agent: Agent, round: VoiceRound, incoming: Message,
    voice: VoiceTurnContext, signal: AbortSignal): Promise<string> {
    const conversationId = current.id
    const conversation = { ...current, messages: [...current.messages.filter((m) => !m.voiceCall), ...voice.history]
      .sort((a, b) => (a.createdAt - b.createdAt) || ((a.seq ?? 0) - (b.seq ?? 0))) }
    const greeting = voiceGreeting(round.user)
    if (greeting) return greeting
    const progressQuestion = voiceProgressQuestion(round.user)
    if (progressQuestion) {
      const progress = this.voiceProgress(current, agent.id, round.user, voice)
      if (progress) return progress
    }
    if (isStopOnly(round.user)) {
      const snapshot = this.liveTaskSnapshot(conversationId, agent.id)
      const stopped = [snapshot.running || snapshot.backgroundTasks.length ? '后台任务' : '',
        snapshot.handoffs.length ? '队友派活' : '', snapshot.renders.length ? '工作台制作' : ''].filter(Boolean)
      this.cancelCurrentWork(conversationId)
      return stopped.length ? '已停止' + stopped.join('和') + '。' : '现在没有进行中的任务。'
    }
    if (isRedirect(round.user)) this.cancelCurrentWork(conversationId)
    let routine = ''
    if (await this.scheduleFromChat(conversation, incoming, [agent], signal, voice, (text) => { routine = text })) return routine
    if (voiceDispatchIntent(round.user) && /查(?:个|点|一下)?(?:东西|问题)(?:吧)?[\p{P}\s]*$/u.test(round.user)) {
      return '你想让他查哪件事？'
    }
    const team = this.getTeam()
    const namedTask = agent.id !== 'writer' && this.actions && !routine &&
      namedVoiceTask(round.user, team.agents.filter((item) => item.id !== agent.id).map((item) => item.name))
    if (namedTask) {
      const args = { targets: [namedTask.name], message: namedTask.request, waitForReply: false }
      const review = reviewByRules(team, 'MessageBot', args)
      const requiresApproval = review === 'require' || (review !== 'allow' && !agent.autoApproveTools && needsApproval(agent, 'MessageBot'))
      if (requiresApproval && !await this.approvals.ask(conversation.id, agent.id, 'MessageBot', args, signal)) return '这次派活未获批准。'
      await this.collaborate('MessageBot', args, conversation, agent.id, incoming, 0, signal, round.user, voice)
      const accepted = round.receipts.some((receipt) => receipt.kind === 'handoff' && (receipt.status === 'scheduled' || receipt.status === 'completed'))
      return accepted ? `已交给${namedTask.name}处理。` : '派活结果待确认。'
    }
    if (/^(?:收到|好的|谢谢(?:你|啦)?)[\p{P}\s]*$/u.test(round.user)) return '好。'
    const skill = invokedSkill(team, round.user)
    const allowedSkill = skill && skillQuota(this.getTeam(), agent) > 0 && Object.hasOwn(skillsFor(this.getTeam(), agent), skill.id)
      ? { id: incoming.id, text: expandSkills(this.getTeam(), round.user), skillId: skill.id } : undefined
    const teamCommand = ['ManageRoutine', 'CreateGroupChat', 'CreateBot'].some((tool) => voicePermitsTeamTool(round.user, tool)) ||
      /^(?:请|麻烦)?(?:帮我)?(?:让|叫|派给|交给|安排)/u.test(round.user)
    if (agent.id !== 'writer' && !routine && !teamCommand && !progressQuestion && (allowedSkill || voiceChatMode(round.user) === 'work')) {
      this.startVoiceWork(conversationId, agent, incoming, voice, allowedSkill)
      return this.workAcknowledgement(agent, incoming, needsWebVerification(round.user), true)
    }
    const snapshot = this.liveTaskSnapshot(conversationId, agent.id)
    const live = { ...snapshot, recentCompleted: snapshot.recentCompleted.slice(-2) }
    const note = '当前在语音通话。仅回答这一句，35 字左右。进度依据实时快照。含混就简短问清。' +
      (this.hasActiveWork(snapshot) || live.recentCompleted.length ? '\n实时任务：' + JSON.stringify(live) : '') +
      (progressQuestion ? ' 当前找不到匹配的任务回执，问清用户指哪一项。' : '')
    const answer = await this.turn(conversationId, agent, signal, incoming, note, undefined, allowedSkill, 0, undefined, voice)
    const actions = round.receipts.filter((receipt) => receipt.kind === 'handoff' || receipt.kind === 'group')
    return [routine, actions.length ? actions.map((receipt) => {
      if (receipt.status === 'unconfirmed') return `「${receipt.label}」的结果待确认。`
      if (receipt.status === 'cancelled') return `已停止「${receipt.label}」。`
      if (receipt.kind === 'group') return `已创建「${receipt.label}」${receipt.openingMessageId ? '，并发出开场消息' : ''}。`
      const target = this.getTeam().agents.find((item) => item.id === receipt.botId)?.name ?? '目标 Bot'
      return receipt.status === 'completed' ? `${target}已返回结果，完整结果已同步到聊天。` : `已安排${target}处理。`
    }).join('') : answer].filter(Boolean).join(' ')
  }

  private workAcknowledgement(agent: Agent, incoming: Message, research: boolean, voice: boolean): string {
    if (voice) return agent.devil ? (research ? '行，我去翻官网，查完甩你聊天里。' : '这活我接了，弄完甩你聊天里。') :
      research ? '我去核对最新资料，查完发到聊天里。' : '行，我这就弄，弄完发到聊天里。'
    const pick = (lines: readonly string[]) => {
      let hash = 0
      for (const ch of incoming.id) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0
      return lines[hash % lines.length]!
    }
    if (agent.devil) {
      return pick(research
        ? ['行，我去翻一圈，查完甩你。', '等着，我去给你扒最新消息。']
        : ['行，这活我接了，弄完甩你。', '急啥，我这就给你啃下来。'])
    }
    const creative = /拍一条|短片|视频|分镜|画一张|出图|生图|漫剧|镜头/u.test(incoming.text)
    if (creative) return pick(['收到，我这就安排开工。', '行，我这就对接工作台。', '好，我这就给你排上。'])
    if (research) return pick(['我去查下资料，马上回你。', '稍等，我去核对一下最新消息。', '我先去翻下官网，查完发你。'])
    return pick(['收到，我这就看下。', '行，我这就着手弄。', '稍等，我这就处理，好了叫你。'])
  }

  private voiceDestination(conversationId: string, agentId: string, incoming: Message, voice: VoiceTurnContext, workerId = agentId): Conversation | undefined {
    const current = this.store.get(conversationId)
    return current && voice.valid() && current.memberIds.includes(agentId) &&
      incoming.createdAt > contextCutoff(current, agentId) &&
      [agentId, workerId].every((id) => this.getTeam().agents.some((agent) => agent.id === id)) ? current : undefined
  }

  private startVoiceWork(conversationId: string, agent: Agent, incoming: Message, voice: VoiceTurnContext,
    skill?: { id: string; text: string; skillId: string }): void {
    const id = voiceWriteId(incoming.id, 'research', [agent.id])
    const base: VoiceReceipt = { id, kind: 'research', label: '后台任务', botId: agent.id, status: 'scheduled' }
    if (voice.known(id)) return
    const work: BackgroundWork = { id, source: 'voice', status: 'running', abort: new AbortController(),
      workerId: agent.id, workerName: agent.name, taskExcerpt: incoming.text.trim().slice(0, 160),
      requestAt: incoming.createdAt, startedAt: Date.now(), recentActivity: [] }
    const tasks = this.backgroundTasks.get(conversationId) ?? new Map<string, BackgroundWork>()
    voice.receipt(base)
    const alreadyBusy = this.isBusy(conversationId)
    tasks.set(id, work)
    this.backgroundTasks.set(conversationId, tasks)
    if (!alreadyBusy) emit({ type: 'round', conversationId, running: true })
    const signal = AbortSignal.any([work.abort.signal, AbortSignal.timeout(180_000)])
    signal.addEventListener('abort', () => {
      if (!this.voiceDestination(conversationId, agent.id, incoming, voice)) return
      voice.receipt({ ...base, status: work.abort.signal.aborted ? 'cancelled' : 'failed',
        ...(!work.abort.signal.aborted ? { text: '后台任务超时。' } : {}) })
    }, { once: true })
    const note = '用户已收到简短接单确认。实际完成当前请求，先写一句核心结论，再交付完整结果和来源。' +
      '根据前文消解指代，确实无法确定对象时只问一句。记忆请求按用户授权写入记忆。'
    void this.turn(conversationId, agent, signal, incoming, note, { webSearch: true }, skill, 0, undefined, voice, work, base)
      .catch((error) => {
        if (!signal.aborted && this.voiceDestination(conversationId, agent.id, incoming, voice)) {
          voice.receipt({ ...base, status: 'failed', text: '后台任务写回失败。' })
        }
        console.error('[voice-work] 后台任务失败', error)
      }).finally(() => {
        tasks.delete(id)
        if (!tasks.size && this.backgroundTasks.get(conversationId) === tasks) this.backgroundTasks.delete(conversationId)
        const state = this.rounds.get(conversationId)
        if (state) this.drainQueue(conversationId, state)
        if (!this.isBusy(conversationId)) emit({ type: 'round', conversationId, running: false })
      })
  }

  private publishVoiceResult(conversationId: string, agentId: string, worker: Agent, incoming: Message,
    voice: VoiceTurnContext, base: VoiceReceipt, result: Message, bubble?: string): void {
    const current = this.voiceDestination(conversationId, agentId, incoming, voice, worker.id)
    if (!current) return
    const id = voiceResultMessageId(base.id)
    const existing = current.messages.find((message) => message.id === id)
    const message: Message = existing ?? { id, conversationId, authorId: agentId,
      text: result.text, status: result.status, createdAt: this.store.nextMessageAt(conversationId),
      inReplyTo: incoming.id, inReplyToExcerpt: incoming.text.replace(/\s+/g, ' ').trim().slice(0, 80),
      citations: result.citations, attachments: result.attachments, media: result.media, warnings: result.warnings }
    if (!existing) {
      this.store.addMessage(conversationId, message)
      emit({ type: 'message:done', message })
      this.recordMemory(agentId, current.name, { ...message, text: '[语音任务] ' + message.text }, incoming)
    }
    const done = result.status === 'done'
    voice.receipt({ ...base, status: done ? 'completed' : 'failed', completedAt: Date.now(),
      ...(base.kind === 'handoff' ? { resultId: result.id } : {}),
      chatMessageId: message.id, text: result.text, citations: result.citations, attachments: result.attachments,
      media: result.media, renderTasks: result.renderTasks })
    if (done) this.rememberCompleted(conversationId, { requestAt: incoming.createdAt, workerId: worker.id,
      workerName: worker.name, taskExcerpt: incoming.text.slice(0, 160), summary: handoffResultSummary(result.text), messageId: message.id })
    if (!existing) {
      emit({ type: 'bot:bubble', agentId, conversationId, text: done ? bubble || '查好了' : '处理受阻',
        tone: done ? 'done' : 'error', createdAt: Date.now() })
      if (done) this.actions?.announceWhenIdle?.(conversationId, voiceBrief(handoffResultSummary(result.text), 29).replace(/[。！？!?]+$/u, '') + '，详情在聊天。')
    }
  }

  private progressFromSnapshot(snapshot: ReturnType<Orchestrator['liveTaskSnapshot']>, question: string, includeCompleted = true): string | undefined {
    const named = this.getTeam().agents.find((item) => question.includes(item.name))
    const words = voiceTopicWords(question, named?.name)
    const relevant = (item: { workerId: string; taskExcerpt: string }) =>
      (!named || named.id === item.workerId) && (!words.length || words.some((word) => voiceTopicKey(item.taskExcerpt).includes(word)))
    const renderQuestion = /图片|视频|渲染|出图|画布/u.test(question)
    const schedules = /定时|提醒|计划|日程/u.test(question)
    if (schedules) return undefined
    const active = (renderQuestion ? [] : [
      ...snapshot.backgroundTasks.map((work) => ({ ...work, stage: '处理中' })),
      ...snapshot.handoffs.map((work) => ({ ...work, workerName: work.target })),
      ...(snapshot.work ? [{ ...snapshot.work, stage: '处理中' }] : []),
    ]).filter(relevant).sort((a, b) => b.startedAt - a.startedAt)[0]
    if (active) {
      const step = active.recentActivity.at(-1)
      if (active.stage === '已回报') return active.workerName + '已回报，正在整理结果。'
      return step ? voiceBrief(active.workerName + '还在处理，' + step + '。') :
        voiceBrief(active.workerName + (active.stage === '排队等待处理' ? '的任务还在排队。' :
          '已开始处理「' + active.taskExcerpt.slice(0, 18) + '」，结果出来就同步。'))
    }
    const render = snapshot.renders.findLast(relevant) ?? (renderQuestion && !named ? snapshot.renders.at(-1) : undefined)
    if (render) return '工作台还在制作，' + render.stageLabel + '。'
    if (!includeCompleted || renderQuestion) return undefined
    const completed = snapshot.recentCompleted.findLast(relevant)
    return completed ? voiceBrief(completed.summary, 28).replace(/[。！？!?]+$/u, '') + '，详情在聊天。' : undefined
  }

  private voiceProgress(conversation: Conversation, agentId: string, question: string, voice: VoiceTurnContext): string | undefined {
    const snapshot = this.liveTaskSnapshot(conversation.id, agentId)
    const active = this.progressFromSnapshot(snapshot, question, false)
    if (active) return active
    const kind = /定时|提醒|计划|日程/u.test(question) ? 'routine' :
      /图片|视频|渲染|出图|画布/u.test(question) ? 'render' : 'handoff'
    const named = this.getTeam().agents.find((item) => question.includes(item.name))
    const pending = [...(this.handoffs.get(conversation.id) ?? [])]
    const statuses: VoiceTaskStatus[] = voice.recentReceipts()
      .filter(({ receipt }) => (receipt.kind === kind || kind === 'handoff' && receipt.kind === 'research') && (!named || receipt.botId === named.id))
      .map(({ receipt, at, subject }) => {
        const thread = receipt.conversationId ? this.store.get(receipt.conversationId) : undefined
        const request = thread?.messages.find((m) => m.id === receipt.messageId)
        const result = thread?.messages.findLast((m) => m.handoffSourceId === receipt.messageId && m.status === 'done')
        const task = receipt.renderTasks?.at(-1)
        const finished = result?.text || receipt.text
        const active = pending.find((item) => item.requestId === receipt.messageId)
        const base = { at, subject: [subject, request?.text, receipt.label, finished?.slice(0, 260)].filter(Boolean).join(' ') }
        if (receipt.status === 'cancelled') return { ...base, reply: '这项任务已取消。' }
        if (receipt.status === 'completed' || result || task?.stage === 'completed') {
          return { ...base, completed: true, reply: kind === 'render' ? '制作完成，成品已回传。' :
            receipt.chatMessageId && conversation.messages.some((item) => item.id === receipt.chatMessageId)
              ? voiceBrief(handoffResultSummary(finished), 28).replace(/[。！？!?]+$/u, '') + '，详情在聊天。' : handoffResultSummary(finished) }
        }
        if (receipt.status !== 'scheduled') return { ...base, reply: '这项任务的结果还需要核对。' }
        if (kind === 'routine') return { ...base, reply: '已安排，执行时间在定时记录里。' }
        if (kind === 'render') return { ...base, reply: task?.stage === 'failed' ? '制作遇到问题，详情里有回执。' : '制作已安排，成品还没回传。' }
        return { ...base, reply: active ? `${active.target}已接到任务，结果还没回来。` : '这条查询已发出，最新状态待确认。' }
      })
    if (kind === 'handoff') {
      statuses.push(...snapshot.recentCompleted.filter((item) => !named || item.workerId === named.id).map((item) => ({
        at: item.requestAt, subject: item.taskExcerpt + ' ' + item.summary, completed: true,
        reply: voiceBrief(item.summary, 28).replace(/[。！？!?]+$/u, '') + '，详情在聊天。',
      })))
      statuses.push(...this.textTaskStatuses(conversation, agentId, named, pending))
    }
    const words = voiceTopicWords(question, named?.name)
    const ranked = statuses.map((item) => ({ ...item, relevance: words.filter((word) => voiceTopicKey(item.subject).includes(word)).length }))
      .filter((item) => !words.length || item.relevance > 0)
      .sort((a, b) => b.relevance - a.relevance || b.at - a.at)
    return ranked[0]?.reply
  }

  private textTaskStatuses(conversation: Conversation, agentId: string, named: Agent | undefined, pending: ActiveHandoff[]): VoiceTaskStatus[] {
    const messages = conversation.messages.filter((m) => m.createdAt > contextCutoff(conversation, agentId)).slice(-220)
    const byId = new Map(messages.map((m) => [m.id, m]))
    const linked = new Set<string>()
    const statuses: VoiceTaskStatus[] = []
    for (const [index, relay] of messages.entries()) {
      if (!relay.botRelay) continue
      const source = (relay.botRelay.sourceMessageId ? byId.get(relay.botRelay.sourceMessageId) : undefined) ??
        messages.slice(0, index).findLast((m) => m.authorId === 'user' || m.authorId === 'routine')
      if (source) linked.add(source.id)
      for (const target of relay.botRelay.targets) {
        if (named && target.botId !== named.id) continue
        const thread = this.store.get(target.threadId)
        const request = target.requestId ? thread?.messages.find((m) => m.id === target.requestId) : undefined
        const result = byId.get(`handoff-reply-${relay.id}-${target.botId}`) ??
          (request && thread?.messages.findLast((m) => m.handoffSourceId === request.id && m.authorId === target.botId && m.status === 'done'))
        const active = pending.find((item) => item.relayId === relay.id && (target.requestId ? item.requestId === target.requestId : item.threadId === target.threadId))
        const reply = result ? handoffResultSummary(result.text) : active ?
          `${active.target}已接到任务，结果还没回来。` : '这条派活的最新状态待确认。'
        statuses.push({ at: source?.createdAt ?? relay.createdAt, completed: !!result,
          subject: [source?.text, request?.text, result?.text.slice(0, 260)].filter(Boolean).join(' '), reply })
      }
    }
    for (const [index, source] of messages.entries()) {
      if (source.authorId !== 'user' || linked.has(source.id) || voiceChatMode(source.text) !== 'work' || voiceProgressQuestion(source.text)) continue
      const nextUser = messages.findIndex((m, i) => i > index && m.authorId === 'user')
      const replies = messages.slice(index + 1, nextUser < 0 ? undefined : nextUser)
        .filter((m) => m.authorId === agentId && m.status === 'done' && !m.botRelay && !m.voiceCall && !m.id.startsWith('handoff-reply-'))
      const report = replies.findLast((m) => m.citations?.length)
      const last = replies.at(-1)
      if (named && ![source.text, last?.text].some((value) => value?.includes(named.name))) continue
      if (report) statuses.push({ at: source.createdAt, completed: true, subject: source.text + ' ' + report.text.slice(0, 260),
        reply: handoffResultSummary(report.text) })
      else if (last && voiceTaskClaim(last.text)) {
        const previousReport = statuses.some((item) => item.completed && item.at <= source.createdAt && source.createdAt - item.at < 120_000)
        statuses.push({ at: source.createdAt, subject: source.text, reply: previousReport ?
          '上一份报告已回传，追加查询没找到接单回执。' : '这条查询没有找到实际接单回执，状态待确认。' })
      }
    }
    return statuses
  }

  stopAgent(agentId: string): void {
    for (const state of this.rounds.values()) if (state.activeAgentId === agentId) state.abort?.abort()
    for (const id of this.backgroundTasks.keys()) this.cancelBackground(id, agentId)
  }

  private waitForIdle(conversationId: string, timeoutMs = 15 * 60_000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    return new Promise((resolve, reject) => {
      const check = (): void => {
        const state = this.rounds.get(conversationId)
        const remaining = deadline - Date.now()
        if (!state || (!state.running && !state.steeringQueue.length)) resolve()
        else if (remaining <= 0) reject(new Error(`等待会话 ${conversationId} 空闲超时（${timeoutMs} 毫秒）`))
        else setTimeout(check, Math.min(500, remaining))
      }
      check()
    })
  }

  private state(conversationId: string): RoundState {
    let s = this.rounds.get(conversationId)
    if (!s) {
      s = { running: false, abort: null, steeringQueue: [] }
      this.rounds.set(conversationId, s)
    }
    return s
  }

  private async runRound(conversationId: string, job: RoundState['steeringQueue'][number]): Promise<void> {
    const state = this.state(conversationId)
    state.running = true
    state.activeMessageId = job.message.id
    state.abort = new AbortController()
    emit({ type: 'round', conversationId, running: true })
    let answer = ''
    try {
      answer = await this.speakers(conversationId, job, state.abort.signal)
    } catch (err) {
      console.error('[orchestrator]', err)
    } finally {
      try { job.complete?.(answer) }
      catch (error) { console.error('[orchestrator] 回合回执失败', error) }
      state.liveWork = undefined
      state.running = false
      state.abort = null
      state.activeAgentId = undefined
      state.activeMessageId = undefined
      if (!this.drainQueue(conversationId, state) && !this.isBusy(conversationId)) emit({ type: 'round', conversationId, running: false })
    }
  }

  private drainQueue(conversationId: string, state: RoundState): boolean {
    if (state.running || [...(this.backgroundTasks.get(conversationId)?.values() ?? [])].some((task) => task.status === 'running')) return false
    const next = state.steeringQueue.shift()
    if (next) void this.runRound(conversationId, next)
    else if (this.rounds.get(conversationId) === state) this.rounds.delete(conversationId)
    return !!next
  }

  private snapshot(conversation: Conversation, hasVoice = false) {
    const pending = new Set(this.rounds.get(conversation.id)?.steeringQueue.map((entry) => entry.message.id))
    const messages = conversation.messages.filter((message) => !pending.has(message.id) && !message.voiceCall)
    const voice = hasVoice ? undefined : this.actions?.voiceHistory?.(conversation)
    return { ...conversation, messages: voice?.length ? [...messages, ...voice].sort((a, b) => (a.createdAt - b.createdAt) || ((a.seq ?? 0) - (b.seq ?? 0))) : messages }
  }

  private async speakers(conversationId: string, job: RoundState['steeringQueue'][number], signal: AbortSignal): Promise<string> {
    const conversation = this.store.get(conversationId)
    if (!conversation) return ''
    const team = this.getTeam()
    const members = team.agents.filter((a) => conversation.memberIds.includes(a.id))
    if (!job.forced && await this.scheduleFromChat(conversation, job.message, members, signal)) return ''
    let queue = job.forced ?? initialQueue(team, conversation, job.message.text)
    const acknowledgement = job.message.authorId === 'user' && !job.message.replyTo && !job.message.attachments?.length &&
      /^(收到|好的|太棒了|牛(?:啊|了)?|厉害|哈哈+|谢谢(?:你|啦)?)[\p{P}\s]*$/u.exec(job.message.text)?.[1]
    const reactor = queue?.[0] ?? members.find((agent) => agent.isPrimary && !agent.muted) ?? members.find((agent) => !agent.muted)
    if (acknowledgement && reactor && !signal.aborted) {
      this.react(conversation, reactor.id, job.message.id, /牛|厉害|棒/.test(acknowledgement) ? '🔥' :
        /哈哈/.test(acknowledgement) ? '😂' : /谢谢/.test(acknowledgement) ? '❤️' : '👌')
      return ''
    }
    let mode: RouteMode = 'discuss'
    if (queue === null) {
      const route = await routeSpeakers(team, this.snapshot(conversation), job.message.text, signal)
      queue = route.speakers
      mode = route.mode
      console.log(`[router] ${conversation.id}: ${route.speakers.map((a) => a.name).join(', ') || 'nobody'} (${route.mode}) — ${route.why}`)
    }
    const expanded = expandSkills(team, job.message.text)
    const skill = invokedSkill(team, job.message.text)
    const skillTurn = skill ? { id: job.message.id, text: expanded, skillId: skill.id } : undefined
    const options = skill?.id === 'daily-brief' && job.options.webSearch === undefined
      ? { ...job.options, webSearch: true } : job.options
    const turns = new Map<string, number>()
    let count = 0
    let first = true
    let answer = ''

    while (queue.length > 0 && count < team.settings.maxMessagesPerRound && !signal.aborted) {
      const agent = queue.shift()
      if (!agent) break
      if (job.message.createdAt <= contextCutoff(conversation, agent.id) || !this.getTeam().agents.some((a) => a.id === agent.id)) continue
      // A newer owner message arrived mid-round: let the next round handle it with fresh context.
      if (!first && this.state(conversationId).steeringQueue.length > 0) break
      count++
      turns.set(agent.id, (turns.get(agent.id) ?? 0) + 1)
      const buildNote = first && mode === 'build' && agent.tools.some((t) => ['Edit', 'Write'].includes(t)) ? BUILD_NOTE : undefined
      const note = first ? (job.note ?? buildNote) : undefined
      first = false
      const state = this.state(conversationId)
      state.activeAgentId = agent.id
      const allowedSkill = skillTurn && skillQuota(team, agent) > 0 && Object.hasOwn(skillsFor(team, agent), skillTurn.skillId) ? skillTurn : undefined
      const reply = await this.turn(conversationId, agent, signal, job.message, [job.interrupt ? '请优先处理用户最新的改向指令。' : '', note].filter(Boolean).join(' ') || undefined, options, allowedSkill, job.depth ?? 0, job.handoffRequest)
      if (reply) answer = reply
      state.activeAgentId = undefined
      if (!reply || job.forced || conversation.kind !== 'group') continue
      for (const m of findMentions(reply, members, agent.id)) {
        const taken = turns.get(m.id) ?? 0
        if (taken >= team.settings.maxTurnsPerAgentPerRound) continue
        if (queue.some((q) => q.id === m.id)) continue
        queue.push(m)
      }
    }
    return answer
  }

  /** Runs one agent turn, streaming into a message. Returns the final text ('' if skipped/error). */
  private async turn(conversationId: string, agent: Agent, signal: AbortSignal, incoming: Message,
    note?: string, options?: TurnOptions, skillTurn?: { id: string; text: string; skillId: string }, depth = 0,
    handoffRequest?: string, voice?: VoiceTurnContext, background?: BackgroundWork, receipt?: VoiceReceipt): Promise<string> {
    const current = this.store.get(conversationId)
    if (!current) return ''
    const round = this.rounds.get(conversationId)
    const liveWork: WorkProgress | undefined = background ?? (!voice && round ? {
      workerId: agent.id, workerName: agent.name, taskExcerpt: incoming.text.trim().slice(0, 160),
      startedAt: Date.now(), recentActivity: [] } : undefined)
    if (liveWork && round && !voice) round.liveWork = liveWork
    const conversation = voice ? { ...current, messages: [...current.messages.filter((m) => !m.voiceCall), ...voice.history]
      .sort((a, b) => (a.createdAt - b.createdAt) || ((a.seq ?? 0) - (b.seq ?? 0))) } : current
    const team = this.getTeam()
    const provider = team.providers[agent.provider] ?? team.providers.deepseek ?? DEEPSEEK_PROVIDER
    const voiceMode = voice && !background ? skillTurn ? 'work' : voiceChatMode(incoming.text) : undefined
    const voiceTeamTools = voice ? ['MessageBot', 'CreateGroupChat', 'CreateBot', 'ManageRoutine']
      .filter((tool) => voicePermitsTeamTool(incoming.text, tool)) : undefined
    const canSpeakDeltas = voiceMode === 'chat' && agent.provider === 'deepseek'
    if (canSpeakDeltas) voice?.allowInterrupt?.()
    const message: Message = {
      id: randomUUID(),
      conversationId,
      authorId: agent.id,
      text: '',
      createdAt: this.store.nextMessageAt(conversationId),
      status: 'streaming',
      activity: [],
      inReplyTo: incoming.id,
      inReplyToExcerpt: incoming.text.replace(/\s+/g, ' ').trim().slice(0, 80),
      ...(conversation.kind === 'bot_dm' ? { handoffSourceId: incoming.id } : {}),
    }
    this.memory.ensure(agent.id)
    const notes = this.memory.read(agent.id)
    if (!voice) emit({ type: 'typing', conversationId, agentId: agent.id, on: true })
    let started = false
    let visibleInTimeline = false
    const start = (): void => {
      if (started) return
      started = true
      if (voice) return
      message.createdAt = this.store.nextMessageAt(conversationId)
      this.store.addMessage(conversationId, message)
      emit({ type: 'message:start', message })
    }
    const ensureVisibleAtTail = (): void => {
      if (visibleInTimeline) return
      visibleInTimeline = true
      if (voice) return
      if (!started) {
        start()
        return
      }
      const moved = this.store.moveMessageToTail(conversationId, message.id)
      if (moved) emit({ type: 'message:start', message: moved })
    }

    // Fresh provider turns ensure the explicit transcript is the complete history sent to the model.
    const archive = (reply: Message) => {
      if (!this.getTeam().agents.some((a) => a.id === agent.id)) return
      this.recordMemory(agent.id, conversation.name, reply, incoming)
    }

    if (conversation.kind === 'dm' && incoming.authorId === 'user' && !incoming.attachments?.length &&
        isRenderPromptQuestion(incoming.text)) {
      const text = await lookupRenderPrompt(team, conversation, agent, incoming, signal)
      if (voice) return signal.aborted || !voice.valid() ? '' : text
      emit({ type: 'typing', conversationId, agentId: agent.id, on: false })
      if (signal.aborted || !this.store.get(conversationId)?.messages.some((item) => item.id === incoming.id)) return ''
      const reply: Message = { ...message, text, status: 'done' }
      this.store.addMessage(conversationId, reply)
      emit({ type: 'message:done', message: reply })
      return text
    }

    const snapshot = this.snapshot(conversation, !!voice)
    if (conversation.kind === 'dm' && !voice) {
      const position = snapshot.messages.findIndex((item) => item.id === incoming.id)
      if (position >= 0) snapshot.messages = snapshot.messages.filter((item, index) => index <= position || item.authorId !== 'user')
    }
    const renders = new Map<string, Message>()
    const canRouteChoiceHandoff = conversation.kind === 'dm' && incoming.authorId === 'user' &&
      incoming.replyTo?.choiceIndex !== undefined
    let handedOff = false
    let choiceStarted = false
    let insideBubble = false
    let pendingText = ''
    let suppressMarkup = false
    const streamMarkers = [CHOICES_OPEN, BUBBLE_OPEN, '<｜｜DSML｜｜', '<dsml>', '<|dsml|>', '<antml:', '</antml:',
      '<antmlthinking', '<function_calls', '</function_calls', '<invoke', '</invoke', '<parameter', '</parameter']
    let draftText = ''
    const sendDelta = (delta: string): void => {
      if (!delta) return
      // 模型偶尔把工具调用按私有格式写进正文：一旦出现协议标记，后面整段都不显示。
      if (suppressMarkup) return
      const cleaned = stripToolMarkup(delta, false)
      if (cleaned.length < delta.length) suppressMarkup = true
      if (!cleaned) return
      draftText += cleaned
      if (!renders.size && !message.renderTasks?.length && !(canRouteChoiceHandoff && draftText.trimStart().startsWith('@'))) {
        ensureVisibleAtTail()
        message.streamPhase = 'speaking'
        message.text = draftText
        if (canSpeakDeltas) voice?.delta?.(cleaned)
        else if (!voice) emit({ type: 'message:delta', conversationId, messageId: message.id, delta: cleaned })
      }
    }
    const recordActivity = (line: string) => {
      start()
      message.streamPhase = 'thinking'
      message.activity?.push(line)
      const short = line.replace(/\s+/gu, ' ').trim().slice(0, 120)
      if (liveWork && short) {
        liveWork.recentActivity = [...liveWork.recentActivity.filter((item) => item !== short), short].slice(-5)
      }
      if (!voice) emit({ type: 'message:activity', conversationId, messageId: message.id, line })
    }
    const shouldAck = !voice && agent.id !== 'writer' && conversation.kind === 'dm' &&
      incoming.authorId === 'user' && !note
    const ack = shouldAck ? setTimeout(() => {
      const live = this.store.get(conversationId)
      if (signal.aborted || draftText.trim() || renders.size > 0 || live?.messages.findLast((item) => item.authorId === 'user')?.id !== incoming.id ||
          (message.streamPhase !== 'thinking' && voiceChatMode(incoming.text) !== 'work')) return
      const research = needsWebVerification(incoming.text) || agent.replyProfile === 'research' || agent.role === '调研'
      try { this.postQuickReply(conversationId, agent, incoming, this.workAcknowledgement(agent, incoming, research, false)) }
      catch (error) { console.error('[quick-reply] 接单回执写入失败', error) }
    }, this.actions?.quickAckDelayMs ?? 9000).unref() : undefined
    const result = await runAgentTurn({
      team,
      conversation: skillTurn ? { ...snapshot, messages: snapshot.messages.map((m) => m.id === skillTurn.id ? { ...m, text: skillTurn.text } : m) } : snapshot,
      agent,
      provider,
      signal,
      notes,
      messageId: message.id,
      vault: this.memory,
      getAgents: () => this.getTeam().agents,
      input: incoming,
      collaboration: async (name, args) => {
        const response = await this.collaborate(name, args, conversation, agent.id, incoming, depth, signal, handoffRequest, voice)
        if (name === 'MessageBot') handedOff = true
        return response
      },
      queueDirector: this.actions?.director ? (request) => {
        const key = JSON.stringify(['director', request])
        const existing = renders.get(key)
        if (existing) return existing
        const queued = this.actions!.director!(conversation, request, agent.id, voice)
        renders.set(key, queued)
        return queued
      } : undefined,
      queueGenerate: this.actions?.generate ? (request) => {
        const key = JSON.stringify(['generate', request])
        const existing = renders.get(key)
        if (existing) return existing
        const queued = this.actions!.generate!(conversation, request, agent.id, incoming, voice)
        renders.set(key, queued)
        return queued
      } : undefined,
      allowImage: this.allowedFile,
      explicitSkillId: skillTurn?.skillId,
      options,
      backgroundWork: !!background,
      voiceMode,
      voiceTeamTools,
      ...(note ? { note } : {}),
      handlers: {
        onDelta: (delta) => {
          if (choiceStarted) return
          pendingText += delta
          if (!draftText && !insideBubble && pendingText.trimStart() && SKIP_TOKEN.startsWith(pendingText.trimStart())) return
          while (pendingText.length > 0) {
            if (insideBubble) {
              const closeAt = pendingText.indexOf(BUBBLE_CLOSE)
              if (closeAt < 0) {
                const keep = Math.min(pendingText.length, BUBBLE_CLOSE.length - 1)
                pendingText = pendingText.slice(pendingText.length - keep)
                break
              }
              pendingText = pendingText.slice(closeAt + BUBBLE_CLOSE.length)
              insideBubble = false
              continue
            }
            const choiceAt = pendingText.indexOf(CHOICES_OPEN)
            const bubbleAt = pendingText.indexOf(BUBBLE_OPEN)
            if (choiceAt >= 0 && (bubbleAt < 0 || choiceAt < bubbleAt)) {
              sendDelta(pendingText.slice(0, choiceAt))
              pendingText = ''
              choiceStarted = true
              break
            }
            if (bubbleAt >= 0) {
              sendDelta(pendingText.slice(0, bubbleAt))
              pendingText = pendingText.slice(bubbleAt + BUBBLE_OPEN.length)
              insideBubble = true
              continue
            }
            let suffix = Math.min(pendingText.length, 16)
            while (suffix && !streamMarkers.some((marker) => marker.startsWith(pendingText.slice(-suffix).toLowerCase()) && suffix < marker.length)) suffix--
            const ready = pendingText.length - suffix
            sendDelta(pendingText.slice(0, ready))
            pendingText = pendingText.slice(ready)
            break
          }
        },
        onReasoning: (delta) => {
          if (liveWork && !liveWork.recentActivity.length) liveWork.recentActivity.push('正在梳理任务')
          if (voice) return
          start()
          message.streamPhase = 'thinking'
          message.reasoning = (message.reasoning ?? '') + delta
          emit({ type: 'message:reasoning', conversationId, messageId: message.id, delta })
        },
        onActivity: recordActivity,
        onRender: (task) => {
          if (voice) {
            message.renderTasks = [...(message.renderTasks ?? []).filter((item) => item.id !== task.id), task]
            voice.render(message)
            return
          }
          if (!this.store.get(conversationId)?.messages.some((existing) => existing.id === message.id) && started) return
          if (!this.getTeam().agents.some((person) => person.id === agent.id)) return
          ensureVisibleAtTail()
          if (this.store.setRenderTask(task)) emit({ type: 'render:update', task })
          // 出图过程中不硬塞话术：正文留空，等它自己说或完成后补一句。
        },
        onToolPermission: async (tool, input) => {
          const verdict = reviewByRules(this.getTeam(), tool, input)
          if (verdict === 'allow') return true
          recordActivity(`等待审批：${tool}`)
          if (!voice && conversation.kind !== 'bot_dm') {
            emit({ type: 'bot:bubble', agentId: agent.id, conversationId, text: '等你确认', tone: 'done', createdAt: Date.now() })
          }
          return this.approvals.ask(conversationId, agent.id, tool, input, signal)
        },
      },
    }).catch((err): TurnResult => ({ text: '', error: err instanceof Error ? err.message : String(err) }))
      .finally(() => clearTimeout(ack))
    if (!signal.aborted && result.error && !insideBubble) sendDelta(pendingText)
    delete message.streamPhase
    if (!voice) emit({ type: 'typing', conversationId, agentId: agent.id, on: false })
    if (!this.store.get(conversationId) || !this.getTeam().agents.some((person) => person.id === agent.id)) return ''

    const tasks = message.renderTasks ?? []
    const completed = result.media?.[0] ?? tasks.findLast((task) => task.stage === 'completed' && task.media)?.media
    const includeRenderParameters =
      /(?:告诉|列出|附上|说一下|报一下|给我看|用了什么|什么模型|什么画幅|多少|是多少|是什么|what|show|include|report)/iu.test(incoming.text) &&
      /参数|配置|模型|画幅|比例|种子|步数|seed|lora|settings|model|aspect ratio/iu.test(incoming.text)
    const publicText = (text: string) => renderReplyText({ ...message, text, media: result.media }, includeRenderParameters, renders.size > 0)
    const publicWarnings = renderReplyWarnings({ ...message, media: result.media, warnings: result.warnings })
    const metadata = {
      ...(result.usage ? { usage: result.usage } : {}),
      ...(result.reasoning ? { reasoning: result.reasoning } : {}),
      ...(result.citations?.length ? { citations: result.citations } : {}),
      ...(result.media?.length ? { media: result.media } : {}),
      ...(publicWarnings.length ? { warnings: publicWarnings } : {}),
    }

    if (voice) {
      if (signal.aborted || !this.voiceDestination(conversationId, agent.id, incoming, voice)) return ''
      if (result.usage) { this.store.recordSilentUsage(conversationId, agent.id, result.usage); this.emitUsage() }
      const split = splitBubbleReply(result.text)
      const plain = stripSkip(publicText(stripToolMarkup(splitChoiceReply(split.text).text))).trim()
      if (background && receipt) {
        const committed = !!(plain || completed || result.media?.length)
        if (!committed && (renders.size || handedOff)) {
          voice.receipt({ ...receipt, status: 'completed', text: '已提交处理，进展见对应回执。' })
          return ''
        }
        const text = result.error ? '处理受阻：' + result.error : plain || (committed ? '' : '后台没有返回可交付的结果。')
        const attachments = collectAttachments(text, message.activity ?? [], this.allowedFile)
        this.publishVoiceResult(conversationId, agent.id, agent, incoming, voice, receipt,
          { ...message, ...metadata, text, attachments, status: result.error || !committed ? 'error' : 'done' }, split.bubble)
        return text
      }
      const snapshot = this.liveTaskSnapshot(conversationId, agent.id)
      if (voiceMode === 'chat' && voiceWorkClaim(plain) && !this.hasActiveWork(snapshot) &&
          !(voiceProgressQuestion(incoming.text) && this.voiceProgress(current, agent.id, incoming.text, voice))) {
        return '这句我没拿到可确认的答复。'
      }
      const committed = renders.size > 0 || handedOff
      const text = result.error ? committed ? '任务已提交，详细状态请查看通话记录。' : '这轮没有收到可确认的答复，请再说一次。'
        : plain || (committed ? '已提交，处理结果会更新到通话记录。' : '刚才没拿到可用的回复，你可以再说一次。')
      const attachments = collectAttachments(text, message.activity ?? [], this.allowedFile)
      if (tasks.length || result.media?.length || attachments.length) voice.render({ ...message, text, status: result.error ? 'error' : 'done',
        media: result.media, attachments })
      return text
    }

    if (signal.aborted) {
      if (started) {
        if (draftText.trim() || tasks.length || completed) {
          const text = publicText(draftText).trimEnd()
          const done = this.store.updateMessage(conversationId, message.id, { text, status: 'done', ...metadata, handoffSourceId: undefined })
          if (done) { emit({ type: 'message:done', message: done }); archive(done) }
        } else {
          this.store.removeMessage(conversationId, message.id)
          emit({ type: 'message:remove', conversationId, messageId: message.id })
        }
      }
      if (result.usage && (!started || !draftText.trim() && !tasks.length && !completed)) this.store.recordSilentUsage(conversationId, agent.id, result.usage)
      this.emitUsage()
      return ''
    }
    if (result.error && !completed && !renders.size) {
      ensureVisibleAtTail()
      const text = tasks.length ? '' : draftText.trim() || `⚠️ ${result.error}`
      const done = this.store.updateMessage(conversationId, message.id, { text, status: 'error', ...metadata }) ?? { ...message, text, status: 'error' as const, ...metadata }
      emit({ type: 'message:done', message: done })
      archive(done)
      this.emitUsage()
      return ''
    }

    const rawBubbleSplit = splitBubbleReply(result.error ? '' : result.text)
    const botBubble = rawBubbleSplit.bubble
    if (renders.size && botBubble) {
      for (const renderMsg of renders.values()) this.actions?.setRenderBubble?.(renderMsg.id, botBubble)
    }
    const reply = splitChoiceReply(rawBubbleSplit.text)
    const hadMarkup = reply.text.length !== rawBubbleSplit.text.trim().length
    reply.text = publicText(stripToolMarkup(reply.text))
    if (canRouteChoiceHandoff && reply.text.startsWith('@')) {
      const target = findMentions(reply.text, team.agents, agent.id).find((item) =>
        reply.text.toLowerCase().startsWith('@' + item.name.toLowerCase()))
      const instruction = target && reply.text.slice(target.name.length + 1).replace(/^[\s:：，,]+/u, '')
      if (target && instruction && /请|查|核实|确认|补充|跟进|接着|负责|交付/u.test(instruction.slice(0, 220))) {
        if (!handedOff) {
          const args = { targets: [target.id], message: instruction, waitForReply: false }
          const review = reviewByRules(this.getTeam(), 'MessageBot', args)
          const needsReview = review === 'require' || (review !== 'allow' && !agent.autoApproveTools && needsApproval(agent, 'MessageBot'))
          const allowed = !needsReview || await this.approvals.ask(conversation.id, agent.id, 'MessageBot', args, signal)
          if (allowed && !signal.aborted && this.store.get(conversationId)?.messages.some((item) => item.id === incoming.id)) {
            try {
              await this.collaborate('MessageBot', args, conversation, agent.id, incoming, depth, signal, handoffRequest)
              handedOff = true
            } catch (error) { console.error('[bot-handoff] 无法派发选择卡里的交接', error) }
          }
        }
        if (handedOff && !reply.choiceCard && !result.media?.length && !publicWarnings.length) {
          if (started) {
            this.store.removeMessage(conversationId, message.id)
            emit({ type: 'message:remove', conversationId, messageId: message.id })
          }
          if (result.usage) this.store.recordSilentUsage(conversationId, agent.id, result.usage)
          this.emitUsage()
          return ''
        }
        if (!handedOff) reply.text = '这条交接还未发出。'
      }
    }
    if (!reply.text && !reply.choiceCard && !completed && !publicWarnings.length && !tasks.length && !renders.size) {
      if (hadMarkup) {
        reply.text = '（这一步只返回了工具调用格式，已丢弃。再说一次「继续」，我重新执行。）'
      } else if (conversation.kind === 'dm' && incoming.authorId === 'user') {
        reply.text = '刚才没拿到可用的回复。你可以重发这一句。'
      } else {
        // A skipped group turn still counts toward usage.
        if (started) {
          this.store.removeMessage(conversationId, message.id)
          emit({ type: 'message:remove', conversationId, messageId: message.id })
        }
        if (result.usage) this.store.recordSilentUsage(conversationId, agent.id, result.usage)
        this.emitUsage()
        return ''
      }
    }

    if (renders.size && !reply.text && !reply.choiceCard && !tasks.length) {
      if (started) {
        this.store.removeMessage(conversationId, message.id)
        emit({ type: 'message:remove', conversationId, messageId: message.id })
      }
      if (result.usage) this.store.recordSilentUsage(conversationId, agent.id, result.usage)
      this.emitUsage()
      return ''
    }
    const attachments = collectAttachments(reply.text, message.activity ?? [], this.allowedFile)
    const update = { ...reply, status: 'done' as const, ...metadata, ...(attachments.length ? { attachments } : {}) }
    ensureVisibleAtTail()
    const done = this.store.updateMessage(conversationId, message.id, update) ?? { ...message, ...update }
    emit({ type: 'message:done', message: done })
    if (botBubble && !renders.size && conversation.kind !== 'bot_dm') {
      emit({ type: 'bot:bubble', agentId: agent.id, conversationId, text: botBubble, tone: 'done', createdAt: Date.now() })
    }
    archive(done)
    if (conversation.kind === 'dm' && incoming.authorId === 'user' && reply.text && !handedOff &&
        (voiceChatMode(incoming.text) === 'work' || message.activity?.length)) {
      this.rememberCompleted(conversationId, { requestAt: incoming.createdAt, workerId: agent.id, workerName: agent.name,
        taskExcerpt: incoming.text.slice(0, 160), summary: handoffResultSummary(reply.text), messageId: done.id })
    }
    this.emitUsage()
    return reply.text
  }

  private react(conversation: Conversation, agentId: string, messageId: string, emoji: string): void {
    const target = conversation.messages.find((message) => message.id === messageId && message.status === 'done' && message.authorId === 'user')
    if (!target || !REACTION_EMOJIS.some((item) => item === emoji)) throw new Error('请选择当前会话的用户消息及有效表情')
    const message = this.store.updateMessage(conversation.id, messageId, { botReactions: { ...target.botReactions, [agentId]: emoji } })
    if (message) emit({ type: 'message:done', message })
  }

  private manageRoutine(args: Record<string, unknown>, conversation: Conversation, agent: Agent, team: Team,
    incoming: Message, voice?: VoiceTurnContext): string {
    const { listRoutines, createRoutine, updateRoutine, deleteRoutine } = this.actions ?? {}
    if (!listRoutines || agent.id === 'writer') throw new Error('当前 Bot 未启用定时任务管理')
    const { action } = args
    const visible = listRoutines().filter((routine) => agent.isPrimary || routine.conversationId === conversation.id)
    const receipt = (routine: Routine) => ({
      id: routine.id, name: routine.name, cron: routine.cron, runAt: routine.runAt ?? null,
      nextRunAt: routine.nextRunAt ?? null,
      nextRunLocal: routine.nextRunAt === undefined ? null : localRoutineDate(new Date(routine.nextRunAt)),
      enabled: routine.enabled, conversationId: routine.conversationId, agentId: routine.agentId,
    })
    if (action === 'list') return JSON.stringify({ action, routines: visible.map(receipt) })
    if (action !== 'create' && action !== 'update' && action !== 'delete') {
      throw new Error('action 必须为 list、create、update 或 delete')
    }
    const name = routineText(args.name, 'name')
    const id = routineText(args.id, 'id')
    const resolveAgent = (target: string | undefined, destination: Conversation | undefined): string | undefined => {
      if (target === undefined) return undefined
      const members = team.agents.filter((item) => destination?.memberIds.includes(item.id))
      const exactId = members.find((item) => item.id === target)
      if (exactId) return exactId.id
      const matches = members.filter((item) => item.name === target)
      if (matches.length > 1) throw new Error('任务所在会话有重名 Bot，请使用执行 Bot 的 ID')
      if (!matches[0]) throw new Error('任务所在会话找不到指定的执行 Bot')
      return matches[0].id
    }
    if (action === 'create') {
      if (!createRoutine) throw new Error('当前会话无法创建定时任务')
      const instruction = routineText(args.instruction, 'instruction')
      if (!name || !instruction) throw new Error('创建任务需要 name 和 instruction')
      const { cron = '', runAt } = parseRoutineSchedule(args)
      const agentId = resolveAgent(routineText(args.agentId, 'agentId'), conversation) ?? agent.id
      const enabled = routineEnabled(args.enabled)
      const routineId = voice ? voiceWriteId(incoming.id, 'routine', [name, instruction, agentId, cron, args.localRunAt, args.delayMinutes, enabled]) : randomUUID()
      const routine = createRoutine({ id: routineId, name, instruction, agentId, conversationId: conversation.id,
        cron, ...(typeof runAt === 'number' ? { runAt } : {}), enabled, createdByBotId: agent.id,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone })
      voice?.receipt({ id: routine.id, kind: 'routine', label: routine.name, status: routine.enabled ? 'scheduled' : 'completed',
        routineId: routine.id, nextRunAt: routine.nextRunAt, timeZone: routine.timeZone })
      return JSON.stringify({ action, routine: receipt(routine) })
    }

    if (!id && !name) throw new Error('请提供任务 ID 或完整名称，可先调用 list 查询')
    const matches = visible.filter((routine) => id ? routine.id === id : routine.name === name)
    const [target] = matches
    if (!target) throw new Error('未找到可管理的任务，请先调用 list 确认')
    if (matches.length > 1) throw new Error('找到多个匹配的任务，请先调用 list 并指定唯一任务 ID')
    if (action === 'delete') {
      if (!deleteRoutine?.(target.id)) throw new Error('无法删除该任务，请先调用 list 确认')
      return JSON.stringify({ action, routine: receipt({ ...target, enabled: false, nextRunAt: undefined }) })
    }
    const patch: RoutinePatch = {
      name: routineText(args.newName, 'newName') ?? (id ? name : undefined),
      instruction: routineText(args.instruction, 'instruction'),
      agentId: resolveAgent(routineText(args.agentId, 'agentId'), this.store.get(target.conversationId)),
      enabled: routineEnabled(args.enabled),
      ...parseRoutineSchedule(args),
    }
    const routine = updateRoutine?.(target.id, patch)
    if (!routine) throw new Error('无法更新该任务，请先调用 list 确认')
    return JSON.stringify({ action, routine: receipt(routine) })
  }

  private async collaborate(name: string, args: Record<string, unknown>, conversation: Conversation, agentId: string,
    incoming: Message, depth: number, signal: AbortSignal, handoffRequest?: string, voice?: VoiceTurnContext): Promise<string> {
    signal.throwIfAborted()
    const live = this.store.get(conversation.id)
    if (voice && (!voice.valid() || !live || incoming.createdAt <= contextCutoff(live, agentId))) throw new Error('当前语音上下文已结束')
    if (name === 'ListBots') return this.listBots(agentId)
    if (voice && !voicePermitsTeamTool(incoming.text, name)) throw new Error('当前一句未明确要求执行这项团队操作，请先用一句话确认。')
    if (name === 'ReactToMessage') {
      if (voice) return '语音没有独立的聊天消息，可以直接口头回应。'
      this.react(conversation, agentId, typeof args.messageId === 'string' ? args.messageId : incoming.id, String(args.emoji ?? ''))
      return '已回应，可用 [SKIP] 结束本轮。'
    }
    const team = this.getTeam()
    const agent = team.agents.find((item) => item.id === agentId)
    if (!this.actions || !agent || agent.id === 'writer') throw new Error('当前 Bot 未启用团队协作工具')
    if (name === 'ManageRoutine') {
      if (!live?.memberIds.includes(agent.id) || incoming.createdAt <= contextCutoff(live, agentId)) {
        throw new Error('当前 Bot 或会话不可用')
      }
      return this.manageRoutine(args, live, agent, team, incoming, voice)
    }
    if (depth >= 2) throw new Error('已达到两层协作上限')
    if (name === 'CreateBot') {
      const input = Object.fromEntries(['name', 'role', 'personality', 'shape', 'color'].map((key) => [key, args[key]]))
      const existing = team.agents.find((item) => item.name === (typeof args.name === 'string' ? args.name.trim() : ''))
      const bot = existing ?? this.actions.createBot?.(input)
      if (!bot) throw new Error('当前会话无法创建 Bot')
      return JSON.stringify({ id: bot.id, name: bot.name, existing: !!existing })
    }
    const resolve = (values: unknown): Agent[] => {
      if (!Array.isArray(values) || !values.length || values.length > 12) throw new Error('请选择 1–12 位 Bot')
      const ids = new Set<string>()
      for (const value of values) {
        const target = team.agents.find((item) => item.id === value) ?? team.agents.find((item) => item.name === value)
        if (!target) throw new Error('找不到指定 Bot：' + String(value).slice(0, 80))
        ids.add(target.id)
      }
      return team.agents.filter((item) => ids.has(item.id))
    }
    if (name === 'CreateGroupChat') {
      const title = typeof args.name === 'string' ? args.name.trim().slice(0, 80) : ''
      if (!title) throw new Error('请输入群聊名称')
      const members = resolve(args.memberNamesOrIds)
      const memberIds = members.map((item) => item.id)
      const initial = typeof args.initialMessage === 'string' ? args.initialMessage.trim().slice(0, 12000) : ''
      const groupId = voice && voiceWriteId(incoming.id, 'group', [title, memberIds, initial])
      const known = groupId ? voice?.known(groupId) : undefined
      if (known) return JSON.stringify(known)
      if (voice && groupId) voice.receipt({ id: groupId, kind: 'group', label: title, status: 'unconfirmed', conversationId: groupId, memberIds })
      try {
        const group = this.store.createGroup(title, memberIds, undefined, groupId)
        emit({ type: 'conversation:upsert', conversation: group })
        const openingMessageId = initial ? this.post(group.id, initial, {
          authorId: agentId, forced: members.filter((item) => item.id !== agentId), depth: depth + 1,
          messageId: groupId ? groupId + '-opening' : undefined,
        }).id : undefined
        if (voice && groupId) voice.receipt({ id: groupId, kind: 'group', label: group.name, status: 'completed',
          conversationId: group.id, memberIds: group.memberIds, openingMessageId })
        return JSON.stringify({ id: group.id, name: group.name, ...(voice ? { memberIds: group.memberIds, openingMessageId } : {}) })
      } catch (error) {
        if (groupId) return JSON.stringify({ id: groupId, status: 'unconfirmed' })
        throw error
      }
    }
    if (name !== 'MessageBot') throw new Error('未知团队工具')
    const text = typeof args.message === 'string' ? args.message.trim().slice(0, 12_000) : ''
    if (!text) throw new Error('请输入交接内容')
    const targets = resolve(args.targets).filter((item) => item.id !== agentId &&
      (conversation.kind !== 'bot_dm' || !conversation.memberIds.includes(item.id)))
    if (!targets.length) throw new Error('请选择其他 Bot，当前私聊的对方会在本轮看到你的回复')
    const userMessage = conversation.messages.findLast((message) =>
      (message.authorId === 'user' || message.authorId === 'routine') &&
      message.createdAt <= incoming.createdAt && message.createdAt > contextCutoff(conversation, agentId))
    const userRequest = handoffRequest ?? (userMessage && [userMessage.replyTo?.excerpt, userMessage.text].filter(Boolean).join('\n'))
    const deliveries = targets.map((target) => ({ target, thread: this.store.getBotThread(agentId, target.id),
      requestId: voice ? voiceWriteId(incoming.id, 'handoff', [target.id, text]) : randomUUID() }))
    for (const { thread } of deliveries) emit({ type: 'conversation:upsert', conversation: thread })
    const relay: Message = {
      id: randomUUID(), conversationId: conversation.id, authorId: agentId, text: '',
      status: 'done', createdAt: this.store.nextMessageAt(conversation.id),
      botRelay: { fromBotId: agentId, sourceMessageId: userMessage?.id,
        targets: deliveries.map(({ target, thread, requestId }) => ({ botId: target.id, threadId: thread.id, requestId })) },
    }
    if (voice) {
      const receipts = this.deliverVoiceHandoffs(deliveries, text, conversation, agentId, incoming, depth, relay, userRequest, voice)
      const accepted = receipts.filter((item) => item.status === 'scheduled' || item.status === 'completed')
      if (accepted.length === 1) {
        const target = this.getTeam().agents.find((item) => item.id === accepted[0]?.botId)?.name ?? '目标 Bot'
        voice.announce?.(`已交给${target}处理。`)
      } else if (accepted.length > 1) voice.announce?.(`已交给 ${accepted.length} 个 Bot 处理。`)
      return JSON.stringify(receipts)
    }
    this.store.addMessage(conversation.id, relay)
    emit({ type: 'message:done', message: relay })
    const waitSignal = AbortSignal.any([signal, AbortSignal.timeout(HANDOFF_WAIT_MS)])
    const replies = deliveries.map(({ target, thread, requestId }) => {
      const wait = args.waitForReply === true && !this.isBusy(thread.id)
      return new Promise<{ bot: string; reply?: string; queued?: boolean }>((resolve) => {
        const pending: ActiveHandoff = { relayId: relay.id, threadId: thread.id, target: target.name,
          workerId: target.id, taskExcerpt: text.slice(0, 160), startedAt: Date.now(), requestId }
        const work = this.handoffs.get(conversation.id) ?? new Set<ActiveHandoff>()
        const resultId = `handoff-reply-${relay.id}-${target.id}`
        const visible = () => {
          const origin = this.store.get(relay.conversationId)
          return !pending.cancelled && !!origin && [agent.id, target.id].every((id) => this.getTeam().agents.some((item) => item.id === id)) &&
            relay.createdAt > contextCutoff(origin, agent.id) && origin.messages.some((item) => item.id === relay.id) &&
            !origin.messages.some((item) => item.id === resultId)
        }
        let deferred = !wait || waitSignal.aborted
        const release = () => {
          deferred = true
          resolve({ bot: target.name, queued: true })
        }
        if (!deferred) waitSignal.addEventListener('abort', release, { once: true })
        let request: Message
        try { request = this.post(thread.id, text, {
          authorId: agentId, messageId: requestId, forced: [target], depth: depth + 1, handoffRequest: userRequest,
          note: '这是团队内部交接。直接回复发起交接的 Bot，第一句用通俗的话说明结果或当前状态，再给交付物、关键证据和仍待核实的事项。',
          complete: (reply) => {
            void (async () => {
              if (!visible()) return release()
              if (!reply) {
                if (!deferred) resolve({ bot: target.name, reply: '未返回文字回复' })
                return
              }
              const result = this.store.get(thread.id)?.messages.findLast((item) =>
                item.authorId === target.id && item.handoffSourceId === request.id && item.status === 'done')
              const summary = await summarizeHandoff(team.providers[agent.provider], agent.model, { from: target.name, userRequest, task: text, report: reply })
              if (!visible()) return release()
              if (!deferred) {
                if (result) this.rememberCompleted(conversation.id, { requestAt: incoming.createdAt,
                  workerId: target.id, workerName: target.name, taskExcerpt: text.slice(0, 160),
                  summary: handoffResultSummary(reply), messageId: result.id, threadId: thread.id })
                resolve({ bot: target.name, reply: summary })
              }
              else {
                const message: Message = {
                  id: resultId, conversationId: conversation.id, authorId: agentId, text: summary, status: 'done',
                  inReplyTo: userMessage?.id,
                  inReplyToExcerpt: userMessage?.text.replace(/\s+/g, ' ').trim().slice(0, 80),
                  createdAt: this.store.nextMessageAt(conversation.id),
                  ...(result?.citations?.length ? { citations: result.citations } : {}),
                  ...(result?.attachments?.length ? { attachments: result.attachments } : {}),
                  ...(result?.media?.length ? { media: result.media } : {}),
                }
                this.store.addMessage(conversation.id, message)
                emit({ type: 'message:done', message })
                this.rememberCompleted(conversation.id, { requestAt: incoming.createdAt, workerId: target.id, workerName: target.name,
                  taskExcerpt: text.slice(0, 160), summary: handoffResultSummary(reply), messageId: message.id })
              }
            })().catch((error) => {
              release()
              console.error('[bot-handoff] 无法写回交接结果', error)
            }).finally(() => {
              waitSignal.removeEventListener('abort', release)
              work.delete(pending)
              if (!work.size && this.handoffs.get(conversation.id) === work) this.handoffs.delete(conversation.id)
            })
          },
        }) } catch (error) {
          waitSignal.removeEventListener('abort', release)
          console.error('[bot-handoff] 交接写入待确认', error)
          resolve({ bot: target.name, reply: '没有取得接单回执，派活待确认。' })
          return
        }
        pending.requestId = request.id
        work.add(pending)
        this.handoffs.set(conversation.id, work)
        if (deferred) release()
      })
    })
    return JSON.stringify(await Promise.all(replies))
  }

  private emitUsage(): void {
    emit({ type: 'usage', usage: summarizeUsage(this.store.list()) })
  }

  private deliverVoiceHandoffs(deliveries: { target: Agent; thread: Conversation }[], text: string, origin: Conversation,
    agentId: string, incoming: Message, depth: number, relay: Message, userRequest: string | undefined, voice: VoiceTurnContext): VoiceReceipt[] {
    return deliveries.flatMap(({ target, thread }) => {
      const id = voiceWriteId(incoming.id, 'handoff', [target.id, text])
      const known = voice.known(id)
      if (known) return [known]
      const base = { id, kind: 'handoff' as const, label: '派活给 ' + target.name, botId: target.id,
        conversationId: thread.id, messageId: id }
      const waiting: VoiceReceipt = { ...base, status: 'unconfirmed' }
      voice.receipt(waiting)
      const work = this.handoffs.get(origin.id) ?? new Set<ActiveHandoff>()
      const pending: ActiveHandoff = { relayId: relay.id, threadId: thread.id, requestId: id, target: target.name,
        workerId: target.id, taskExcerpt: text.slice(0, 160), startedAt: Date.now(),
        onCancel: () => voice.receipt({ ...base, status: 'cancelled' }) }
      work.add(pending)
      this.handoffs.set(origin.id, work)
      const cleanup = () => {
        work.delete(pending)
        if (!work.size && this.handoffs.get(origin.id) === work) this.handoffs.delete(origin.id)
      }
      try {
        this.post(thread.id, text, {
          messageId: id, authorId: agentId, forced: [target], depth: depth + 1, handoffRequest: userRequest,
          note: '这是语音端交来的后台任务。必须实际完成后回报。第一句用不超过 36 字说清关键结果或真实阻碍，随后保留完整资料、来源和交付物。',
          complete: () => {
            try {
              if (pending.cancelled || !this.voiceDestination(origin.id, agentId, incoming, voice, target.id)) return
              const result = this.store.get(thread.id)?.messages.findLast((item) => item.handoffSourceId === id &&
                item.authorId === target.id && item.status === 'done')
              if (result) this.publishVoiceResult(origin.id, agentId, target, incoming, voice, waiting, result)
              else voice.receipt({ ...base, status: 'unconfirmed', text: '目标 Bot 未返回可确认的结果' })
            } finally { cleanup() }
          },
        })
      } catch (error) {
        cleanup()
        console.error('[voice-handoff] 派活写入待确认', error)
        return [waiting]
      }
      const receipt: VoiceReceipt = { ...base, status: 'scheduled' }
      voice.receipt(receipt)
      return [receipt]
    })
  }
}
