import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import { JsonWrites, replaceJson } from './json-writes.js'
import type { Attachment, Conversation, GroupMode, Message, MessageUsage, RenderTask, Routine, Team } from '../shared/types.js'

export class Store {
  private readonly dir: string
  private readonly conversations = new Map<string, Conversation>()
  private readonly writes = new JsonWrites(200, (id, durable) => this.write(this.must(id), durable), 'store')

  constructor(dataDir: string) {
    this.dir = path.join(dataDir, 'conversations')
    mkdirSync(this.dir, { recursive: true })
    for (const f of readdirSync(this.dir)) {
      if (!f.endsWith('.json')) continue
      try {
        const c = JSON.parse(readFileSync(path.join(this.dir, f), 'utf8')) as Conversation
        // A message that was streaming when the server died can never finish.
        let maxSeq = c.nextSeq ?? 0
        for (const [index, m] of c.messages.entries()) {
          if (typeof m.seq === 'number' && m.seq > maxSeq) maxSeq = m.seq
          else if (m.seq === undefined) { maxSeq = Math.max(maxSeq, index + 1); m.seq = maxSeq }
          if (m.status === 'streaming') m.status = 'error'
          for (const task of m.renderTasks ?? []) {
            if (task.stage === 'completed' || task.stage === 'failed') continue
            Object.assign(task, { stage: 'failed', stageLabel: '渲染等待已中断', error: '服务已重启，请先查看工作台队列再重试', updatedAt: Date.now() })
          }
        }
        c.nextSeq = Math.max(maxSeq, c.messages.length)
        this.conversations.set(c.id, c)
      } catch (err) {
        console.warn(`[store] skipping unreadable ${f}:`, err)
      }
    }
  }

  /** Keep one DM per member and retain existing group conversations. */
  seed(team: Team, _legacyInitializeChineseTeam = false): void {
    const agentIds = new Set(team.agents.map((agent) => agent.id))
    for (const c of this.conversations.values()) {
      if (c.kind === 'dm' && !c.memberIds.some((id) => agentIds.has(id)) ||
          c.kind === 'bot_dm' && !c.memberIds.every((id) => agentIds.has(id))) {
        this.removeConversation(c.id)
      } else if (c.kind === 'group') {
        const members = c.memberIds.filter((id) => id === 'user' || agentIds.has(id))
        if (members.length !== c.memberIds.length) {
          c.memberIds = members
          this.flush(c)
        }
      }
    }
    for (const a of team.agents) {
      const id = `dm-${a.id}`
      if (!this.conversations.has(id)) {
        const conversation: Conversation = {
          id,
          kind: 'dm',
          name: a.name,
          memberIds: ['user', a.id],
          messages: [],
          sessions: {},
          createdAt: Date.now(),
        }
        this.flush(conversation)
        this.conversations.set(id, conversation)
      }
    }
  }

  getBotThread(fromId: string, toId: string): Conversation {
    const memberIds = [fromId, toId].sort()
    const id = 'bot-dm-' + createHash('sha256').update(JSON.stringify(memberIds)).digest('hex').slice(0, 32)
    const existing = this.get(id)
    if (existing) return existing
    const thread: Conversation = { id, name: 'Bot 私聊', kind: 'bot_dm', memberIds, messages: [], sessions: {}, createdAt: Date.now() }
    this.conversations.set(id, thread)
    this.flush(thread)
    return thread
  }

  linkCanvas(conversationId: string, id: string, title: string): Conversation | undefined {
    const conversation = this.get(conversationId)
    if (!conversation || conversation.minimaxCanvasId === id && conversation.minimaxCanvasTitle === title) return
    conversation.minimaxCanvasId = id
    conversation.minimaxCanvasTitle = title
    this.flush(conversation)
    return conversation
  }

  createGroup(name: string, memberIds: string[], groupMode?: GroupMode, stableId?: string): Conversation {
    const id = stableId ?? `g-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
    const existing = this.get(id)
    if (existing) return existing
    const c: Conversation = { id, kind: 'group', name, groupMode, memberIds: ['user', ...new Set(memberIds.filter((m) => m !== 'user'))], messages: [], sessions: {}, createdAt: Date.now() }
    this.conversations.set(id, c)
    try { this.flush(c) }
    catch (error) { this.conversations.delete(id); throw error }
    return c
  }

  update(id: string, patch: { name?: string; memberIds?: string[]; pinned?: boolean; hidden?: boolean; groupMode?: GroupMode | null }): Conversation | undefined {
    const c = this.conversations.get(id)
    if (!c) return undefined
    if (patch.name !== undefined && c.kind === 'group') c.name = patch.name
    if (patch.memberIds !== undefined && c.kind === 'group' ) c.memberIds = ['user', ...patch.memberIds.filter((m) => m !== 'user')]
    if (patch.groupMode !== undefined && c.kind === 'group') {
      if (patch.groupMode === null) delete c.groupMode
      else c.groupMode = patch.groupMode
    }
    if (patch.pinned !== undefined) c.pinned = patch.pinned
    if (patch.hidden !== undefined) c.hidden = patch.hidden
    this.flush(c)
    return c
  }

  delete(id: string): boolean {
    const c = this.conversations.get(id)
    if (!c || id === 'group' || c.kind !== 'group') return false
    this.removeConversation(id)
    return true
  }

  private removeConversation(id: string): void {
    const file = path.join(this.dir, `${id}.json`)
    if (existsSync(file)) unlinkSync(file)
    this.conversations.delete(id)
    this.writes.discard(id)
  }

  botConversationIds(agentId: string): Set<string> {
    return new Set([`dm-${agentId}`, ...this.list().filter((c) => c.kind !== 'group' &&
      c.memberIds.includes(agentId)).map((c) => c.id)])
  }

  purgeBot(agentId: string, conversationIds: ReadonlySet<string>, routines: Routine[],
    purgeAttachments: (removed: Attachment[], retained: Attachment[]) => void): void {
    const removedMessages = new Set(routines.flatMap((r) => r.runs.flatMap((run) => run.messageId ?? [])))
    const routineIds = new Set(routines.map((r) => r.id))
    const summaries = new Set<string>()
    for (const c of this.conversations.values()) {
      for (const m of c.messages) {
        if (conversationIds.has(c.id) || m.authorId === agentId || m.routineId && routineIds.has(m.routineId) ||
            m.authorId === 'routine' && !m.routineId && routines.some((r) =>
              r.conversationId === c.id && m.text === `⏰ ${r.name}\n${r.instruction}`)) removedMessages.add(m.id)
        for (const target of m.botRelay?.targets ?? []) {
          if (target.botId === agentId || conversationIds.has(target.threadId)) summaries.add(`handoff-reply-${m.id}-${target.botId}`)
        }
      }
    }
    const removed: Attachment[] = []
    const retained: Attachment[] = []
    const changed: Conversation[] = []
    for (const c of this.conversations.values()) {
      const messages = c.messages.flatMap((message) => {
        const relay = message.botRelay
        const targets = relay?.targets.filter((target) => target.botId !== agentId && !conversationIds.has(target.threadId))
        if (removedMessages.has(message.id) || summaries.has(message.id) ||
            relay && (relay.fromBotId === agentId || !targets?.length || relay.sourceMessageId && removedMessages.has(relay.sourceMessageId)) ||
            message.handoffSourceId && removedMessages.has(message.handoffSourceId)) {
          removed.push(...(message.attachments ?? []))
          return []
        }
        retained.push(...(message.attachments ?? []))
        let next = message
        if (relay && targets && targets.length !== relay.targets.length) next = { ...next, botRelay: { ...relay, targets } }
        if (message.replyTo && (message.replyTo.authorId === agentId || removedMessages.has(message.replyTo.messageId) ||
            summaries.has(message.replyTo.messageId))) next = { ...next, replyTo: undefined }
        if (message.botReactions && Object.hasOwn(message.botReactions, agentId)) {
          const botReactions = { ...message.botReactions }
          delete botReactions[agentId]
          next = { ...next, botReactions }
        }
        return [next]
      })
      if (conversationIds.has(c.id)) continue
      const sessionKeys = Object.keys(c.sessions).filter((key) => key === agentId || key.startsWith(`${agentId}@`))
      if (!c.memberIds.includes(agentId) && !sessionKeys.length && c.botContextClearedAt?.[agentId] === undefined &&
          !c.silent?.some((item) => item.agentId === agentId) && messages.length === c.messages.length &&
          messages.every((message, index) => message === c.messages[index])) continue
      const next = { ...c, messages, memberIds: c.memberIds.filter((id) => id !== agentId),
        sessions: { ...c.sessions }, botContextClearedAt: { ...c.botContextClearedAt }, silent: c.silent?.filter((item) => item.agentId !== agentId) }
      delete next.botContextClearedAt[agentId]
      for (const key of sessionKeys) delete next.sessions[key]
      changed.push(next)
    }
    for (const c of changed) {
      this.flush(c)
      // Running rounds can still hold this conversation object.
      Object.assign(this.must(c.id), c)
    }
    for (const id of conversationIds) this.removeConversation(id)
    purgeAttachments(removed, retained)
  }

  /** Wipe a conversation's messages, usage and sessions. */
  clear(id: string): boolean {
    const c = this.conversations.get(id)
    if (!c) return false
    const next = { ...c, messages: [], sessions: {}, silent: undefined }
    this.flush(next)
    Object.assign(c, next)
    return true
  }

  clearContext(id: string, agentId?: string): boolean {
    const c = this.conversations.get(id)
    if (!c) return false
    const at = Math.max(Date.now(), c.messages.at(-1)?.createdAt ?? 0, c.contextClearedAt ?? 0, agentId ? c.botContextClearedAt?.[agentId] ?? 0 : 0)
    if (agentId) {
      c.botContextClearedAt = { ...c.botContextClearedAt, [agentId]: at }
      for (const key of Object.keys(c.sessions)) if (key === agentId || key.startsWith(`${agentId}@`)) delete c.sessions[key]
    } else {
      c.contextClearedAt = at
      c.sessions = {}
    }
    this.flush(c)
    return true
  }

  nextMessageAt(conversationId: string): number {
    const c = this.must(conversationId)
    return Math.max(Date.now(), (c.contextClearedAt ?? 0) + 1, Math.max(0, ...Object.values(c.botContextClearedAt ?? {})) + 1)
  }

  list(): Conversation[] {
    return [...this.conversations.values()]
  }

  get(id: string): Conversation | undefined {
    return this.conversations.get(id)
  }

  addMessage(conversationId: string, message: Message, durable = false): void {
    const c = this.must(conversationId)
    const floor = Math.max((c.contextClearedAt ?? 0) + 1, Math.max(0, ...Object.values(c.botContextClearedAt ?? {})) + 1)
    if (!message.createdAt || message.createdAt < floor) message.createdAt = this.nextMessageAt(conversationId)
    c.nextSeq = Math.max(c.nextSeq ?? 0, c.messages.at(-1)?.seq ?? 0, c.messages.length) + 1
    if (message.seq === undefined) message.seq = c.nextSeq
    c.messages.push(message)
    if (!durable && message.status !== 'done') {
      this.writes.schedule(c.id)
      return
    }
    try { this.flush(c) }
    catch (error) { c.messages.pop(); throw error }
  }

  moveMessageToTail(conversationId: string, messageId: string): Message | undefined {
    const c = this.must(conversationId)
    const index = c.messages.findIndex((message) => message.id === messageId)
    if (index === -1 || index === c.messages.length - 1) return undefined
    const message = c.messages[index]!
    c.messages.splice(index, 1)
    message.createdAt = this.nextMessageAt(conversationId)
    c.nextSeq = Math.max(c.nextSeq ?? 0, c.messages.at(-1)?.seq ?? 0, c.messages.length) + 1
    message.seq = c.nextSeq
    c.messages.push(message)
    this.writes.schedule(c.id)
    return message
  }

  updateMessage(conversationId: string, messageId: string, patch: Partial<Message>): Message | undefined {
    const c = this.must(conversationId)
    const m = c.messages.find((x) => x.id === messageId)
    if (!m) return undefined
    Object.assign(m, patch)
    if (patch.status === 'done' || patch.status === 'error') this.flush(c)
    else this.writes.schedule(c.id)
    return m
  }

  setRenderTask(task: RenderTask): boolean {
    const c = this.get(task.conversationId)
    const message = c?.messages.find((m) => m.id === task.messageId)
    if (!c || !message) return false
    message.renderTasks ??= []
    const index = message.renderTasks.findIndex((item) => item.id === task.id)
    const previous = message.renderTasks[index]
    if (previous && previous.stage === task.stage && previous.progress === task.progress && previous.samplingProgress === task.samplingProgress && previous.stageLabel === task.stageLabel) return false
    if (index === -1) message.renderTasks.push(task)
    else message.renderTasks[index] = task
    // 卡片最终成功了，就别让气泡一直挂着 error（失败后经恢复链跑通的常见情形）。
    if (task.stage === 'completed' && message.status === 'error') message.status = 'done'
    this.writes.schedule(c.id)
    return true
  }

  /** A skipped turn still costs tokens: keep them as a hidden zero-text message so totals stay honest. */
  recordSilentUsage(conversationId: string, agentId: string, usage: MessageUsage): void {
    const c = this.must(conversationId)
    c.silent ??= []
    c.silent.push({ agentId, usage, at: Date.now() })
    this.writes.schedule(c.id)
  }

  removeMessage(conversationId: string, messageId: string): void {
    const c = this.must(conversationId)
    const i = c.messages.findIndex((x) => x.id === messageId)
    if (i === -1) return
    c.messages.splice(i, 1)
    this.flush(c)
  }

  setSession(conversationId: string, key: string, sessionId: string): void {
    const c = this.must(conversationId)
    c.sessions[key] = sessionId
    this.writes.schedule(c.id)
  }

  clearSession(conversationId: string, key: string): void {
    const c = this.must(conversationId)
    delete c.sessions[key]
    this.writes.schedule(c.id)
  }

  private must(id: string): Conversation {
    const c = this.conversations.get(id)
    if (!c) throw new Error(`unknown conversation ${id}`)
    return c
  }

  flushAll(): void {
    this.writes.flushAll()
  }

  private flush(conversation: Conversation): void {
    this.writes.flush(conversation.id, (_id, durable) => this.write(conversation, durable))
  }

  private write(conversation: Conversation, durable: boolean): void {
    replaceJson(path.join(this.dir, `${conversation.id}.json`), JSON.stringify(conversation, null, 2), durable)
  }
}
