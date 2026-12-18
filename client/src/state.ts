import type { AppState, ApprovalRequest, Conversation, Message, Routine, ServerEvent, Team, UsageSummary } from '../../shared/types.js'

export interface UiState {
  bootId?: string
  seq: number
  team: Team | null
  minimaxStudioUrl?: string
  conversations: Conversation[]
  busy: Set<string>
  typing: Map<string, Set<string>>
  deepSeekConfigured: boolean
  usage: UsageSummary
  routines: Routine[]
  approvals: ApprovalRequest[]
}

export type Action =
  | { type: 'state'; state: AppState }
  | { type: 'event'; event: ServerEvent }

const emptyTotals = { messages: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0 }

export const initialState: UiState = {
  seq: 0,
  team: null,
  conversations: [],
  busy: new Set(),
  typing: new Map(),
  deepSeekConfigured: false,
  usage: { byAgent: {}, byConversation: {}, byModel: {}, total: emptyTotals },
  routines: [],
  approvals: [],
}

function patchConversation(state: UiState, id: string, fn: (c: Conversation) => Conversation): UiState {
  return { ...state, conversations: state.conversations.map((c) => (c.id === id ? fn(c) : c)) }
}

function upsert(messages: Message[], message: Message): Message[] {
  const i = messages.findIndex((m) => m.id === message.id)
  if (i === -1) return [...messages, message]
  const existing = messages[i]!
  const next = messages.slice()
  const moved = message.seq !== undefined ? existing.seq === undefined || message.seq > existing.seq
    : existing.seq === undefined && message.createdAt > existing.createdAt
  if (moved) {
    next.splice(i, 1)
    const seq = message.seq ?? Number.MAX_SAFE_INTEGER
    const after = next.findIndex((item) => {
      const itemSeq = item.seq ?? Number.MAX_SAFE_INTEGER
      return itemSeq > seq || (itemSeq === seq && item.createdAt > message.createdAt)
    })
    next.splice(after === -1 ? next.length : after, 0, message)
    return next
  }
  next[i] = message
  return next
}

function reconcileTyping(state: UiState, conversations: Conversation[], busy: ReadonlySet<string>) {
  const typing = new Map<string, Set<string>>()
  const previous = new Map(state.conversations.map((conversation) => [conversation.id, conversation]))
  for (const conversation of conversations) {
    const active = state.typing.get(conversation.id)
    const before = previous.get(conversation.id)
    if (!busy.has(conversation.id) || !active || conversation.contextClearedAt !== before?.contextClearedAt) continue
    const agents = new Set([...active].filter((id) =>
      conversation.botContextClearedAt?.[id] === before?.botContextClearedAt?.[id]))
    if (agents.size) typing.set(conversation.id, agents)
  }
  return typing
}

export function reducer(state: UiState, action: Action): UiState {
  switch (action.type) {
    case 'state': {
      const { bootId, seq } = action.state
      const newBoot = !!bootId && bootId !== state.bootId
      if (bootId && !newBoot && seq !== undefined && seq < state.seq) return state
      const busy = new Set(action.state.busy)
      return {
        ...state,
        bootId: bootId ?? state.bootId,
        seq: seq ?? (newBoot ? 0 : state.seq),
        team: action.state.team,
        minimaxStudioUrl: action.state.minimaxStudioUrl,
        deepSeekConfigured: action.state.deepSeekConfigured ?? false,
        conversations: action.state.conversations,
        busy,
        typing: newBoot ? new Map() : reconcileTyping(state, action.state.conversations, busy),
        usage: action.state.usage,
        routines: action.state.routines ?? [],
        approvals: action.state.approvals ?? [],
      }
    }
    case 'event': {
      const ev = action.event
      if (ev.bootId && ev.bootId === state.bootId && ev.seq !== undefined && ev.seq <= state.seq) return state
      if (ev.bootId) state = { ...state, bootId: ev.bootId, seq: ev.seq ?? (ev.bootId === state.bootId ? state.seq : 0) }
      switch (ev.type) {
        case 'message:start':
        case 'message:done':
          return patchConversation(state, ev.message.conversationId, (c) => ({ ...c, messages: upsert(c.messages, ev.message) }))
        case 'render:update': {
          const { task } = ev
          return patchConversation(state, task.conversationId, (c) => ({
            ...c,
            messages: c.messages.map((m) => {
              if (m.id !== task.messageId) return m
              const tasks = m.renderTasks ?? []
              const current = tasks.find((item) => item.id === task.id)
              if (current && current.updatedAt > task.updatedAt) return m
              return { ...m, renderTasks: current ? tasks.map((item) => item.id === task.id ? task : item) : [...tasks, task] }
            }),
          }))
        }
        case 'message:delta':
          return patchConversation(state, ev.conversationId, (c) => {
            const existing = c.messages.find((m) => m.id === ev.messageId)
            const message: Message = existing ? { ...existing, text: existing.text + ev.delta, streamPhase: 'speaking' } : {
              id: ev.messageId, conversationId: c.id, authorId: c.memberIds.find((id) => id !== 'user') ?? 'assistant',
              text: ev.delta, createdAt: Date.now(), status: 'streaming', streamPhase: 'speaking',
            }
            return { ...c, messages: upsert(c.messages, message) }
          })
        case 'message:activity':
          return patchConversation(state, ev.conversationId, (c) => ({
            ...c,
            messages: c.messages.map((m) => (m.id === ev.messageId ? { ...m, activity: [...(m.activity ?? []), ev.line], streamPhase: 'thinking' } : m)),
          }))
        case 'message:reasoning':
          return patchConversation(state, ev.conversationId, (c) => ({
            ...c,
            messages: c.messages.map((m) => (m.id === ev.messageId ? { ...m, reasoning: (m.reasoning ?? '') + ev.delta, streamPhase: 'thinking' } : m)),
          }))
        case 'message:reaction':
          return patchConversation(state, ev.conversationId, (c) => ({ ...c, messages: c.messages.map((m) => m.id === ev.messageId ? { ...m, reactions: ev.reactions } : m) }))
        case 'message:remove':
          return patchConversation(state, ev.conversationId, (c) => ({ ...c, messages: c.messages.filter((m) => m.id !== ev.messageId) }))
        case 'typing': {
          if (ev.on && !state.busy.has(ev.conversationId)) return state
          const typing = new Map(state.typing)
          const set = new Set(typing.get(ev.conversationId) ?? [])
          if (ev.on) set.add(ev.agentId)
          else set.delete(ev.agentId)
          if (set.size) typing.set(ev.conversationId, set)
          else typing.delete(ev.conversationId)
          return { ...state, typing }
        }
        case 'round': {
          const busy = new Set(state.busy)
          if (ev.running) busy.add(ev.conversationId)
          else busy.delete(ev.conversationId)
          const typing = new Map(state.typing)
          if (!ev.running) typing.delete(ev.conversationId)
          return { ...state, busy, typing }
        }
        case 'usage':
          return { ...state, usage: ev.usage }
        case 'team':
          return { ...state, team: ev.team, conversations: ev.conversations,
            typing: reconcileTyping(state, ev.conversations, state.busy) }
        case 'conversation:upsert': {
          const current = state.conversations.findIndex((conversation) => conversation.id === ev.conversation.id)
          const conversations = state.conversations.slice()
          if (current === -1) conversations.push(ev.conversation)
          else conversations[current] = ev.conversation
          return { ...state, conversations, typing: reconcileTyping(state, conversations, state.busy) }
        }
        case 'conversation:delete': {
          const busy = new Set(state.busy)
          busy.delete(ev.conversationId)
          const typing = new Map(state.typing)
          typing.delete(ev.conversationId)
          return { ...state, busy, typing, conversations: state.conversations.filter((conversation) => conversation.id !== ev.conversationId) }
        }
        case 'approval:request':
          return { ...state, approvals: [...state.approvals.filter((a) => a.id !== ev.request.id), ev.request] }
        case 'approval:resolved':
          return { ...state, approvals: state.approvals.filter((a) => a.id !== ev.id) }
        case 'routines':
          return { ...state, routines: ev.routines }
        default:
          return state
      }
    }
    default:
      return state
  }
}
