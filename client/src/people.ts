import { t } from './locale.js'
import type { AvatarMood } from './components/Avatar'
import type { Agent, Conversation, Message, RenderTask, Team } from '../../shared/types'
import { renderReplyText } from '../../shared/render-reply'
import { visibleOwnerMessage } from './selection-message'

export interface Person {
  id: string
  label: string
  name: string
  color: string
  kind: 'owner' | 'agent'
  agent?: Agent
}

export function personFor(team: Team, id: string): Person {
  if (id === 'routine') return { id, label: t("Scheduled tasks", '定时任务'), name: t("Scheduled tasks", '定时任务'), color: '#f59e0b', kind: 'agent' }
  if (id === 'user') {
    return { id, label: team.owner.name, name: team.owner.name, color: '#8e8e93', kind: 'owner' }
  }
  const agent = team.agents.find((a) => a.id === id)
  if (!agent) return { id, label: id, name: id, color: '#666', kind: 'agent' }
  return { id, label: agent.name, name: agent.name, color: agent.color, kind: 'agent', agent }
}

export function conversationTitle(team: Team, c: Conversation): string {
  if (c.kind === 'dm') {
    const other = c.memberIds.find((id) => id !== 'user')
    return other ? personFor(team, other).name : c.name
  }
  if (c.id === 'group' && c.name === 'Team') return t("All-hands group", '全员工作群')
  if (c.name) return c.name
  return c.memberIds.map((id) => personFor(team, id).label).join(', ')
}

export function conversationAvatars(c: Conversation): string[] {
  return c.memberIds.filter((id) => id !== 'user')
}

/** Display existing handoffs on the receiving side without duplicating their contents. */
export function withIncomingBotRelays(conversation: Conversation, recipientId: string, conversations: Conversation[]): Conversation {
  const cutoff = Math.max(conversation.contextClearedAt ?? -1, conversation.botContextClearedAt?.[recipientId] ?? -1)
  const threads = new Map(conversations.filter((item) => item.kind === 'bot_dm' && item.memberIds.includes(recipientId))
    .map((item) => [item.id, item]))
  if (!threads.size) return conversation

  const incoming: Message[] = []
  for (const source of conversations) {
    if (source.id === conversation.id) continue
    for (const message of source.messages) {
      const relay = message.botRelay
      if (!relay || message.createdAt <= cutoff || relay.fromBotId === recipientId) continue
      const target = relay.targets.find((entry) => entry.botId === recipientId)
      if (!target || !threads.get(target.threadId)?.memberIds.includes(relay.fromBotId)) continue
      incoming.push({
        id: 'incoming-' + message.id, conversationId: conversation.id, authorId: relay.fromBotId,
        createdAt: message.createdAt, status: 'done', text: '',
        botRelay: { fromBotId: relay.fromBotId, targets: [target] },
      })
    }
  }
  if (!incoming.length) return conversation
  const messages = [...conversation.messages, ...incoming].sort((a, b) => (a.createdAt - b.createdAt) || ((a.seq ?? 0) - (b.seq ?? 0)))
  return { ...conversation, messages }
}

export function conversationPinned(team: Team, c: Conversation): boolean {
  return c.pinned ?? (c.kind === 'dm' && team.agents.some((a) => a.pinned && c.memberIds.includes(a.id)))
}

export function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
}

const isRendering = (task: RenderTask) => task.stage !== 'completed' && task.stage !== 'failed'

function renderIsReady(message?: Message): boolean {
  const tasks = message?.renderTasks ?? []
  return !tasks.some(isRendering) && tasks.some((task) => task.stage === 'completed' && task.media)
}

export function avatarMoods(conversation: Conversation, thinkingAgents?: ReadonlySet<string>): Map<string, AvatarMood> {
  const moods = new Map<string, AvatarMood>([...(thinkingAgents ?? [])].map((id) => [id, 'thinking']))
  const members = new Set(conversation.memberIds.filter((id) => id !== 'user'))
  for (let i = conversation.messages.length - 1; i >= 0; i--) {
    const message = conversation.messages[i]
    if (!message || message.authorId === 'user' || !members.delete(message.authorId)) continue
    if (message.status === 'streaming') {
      const mood = renderIsReady(message) ? 'idle' : message.streamPhase ?? (message.text ? 'speaking' : 'thinking')
      moods.set(message.authorId, mood)
    }
    else if (message.status === 'error' && !moods.has(message.authorId)) moods.set(message.authorId, 'error')
    if (!members.size) break
  }
  return moods
}

export function messageExcerpt(message: Message): string {
  if (message.choiceCard) return message.choiceCard.question
  const clean = (message.authorId === 'user' ? visibleOwnerMessage(message.text) : renderReplyText(message)).replace(/\s+/g, ' ').trim()
  if (clean) return clean
  const render = message.renderTasks?.at(-1)
  if (render) return render.stageLabel
  const images = message.media?.filter((asset) => asset.kind === 'image').length ?? 0
  const videos = message.media?.filter((asset) => asset.kind === 'video').length ?? 0
  const counts = [images ? t("sent ", '发了 ') + images + t(" images", ' 张图片') : '', videos ? t("sent ", '发了 ') + videos + t(" videos", ' 段视频') : ''].filter(Boolean)
  if (counts.length) return counts.join('、')
  if (message.attachments?.length) return t("sent ", '发了 ') + message.attachments.length + t(" attachments", ' 个附件')
  return message.status === 'error' ? t("Reply failed", '回复出错') : message.status === 'streaming' ? t("Replying…", '正在回复…') : t("Empty message", '空消息')
}

export function replyStatus(message?: Message): string {
  const activity = message?.activity?.at(-1) ?? ''
  if (activity === '正在准备开场') return t("Preparing opening", '正在准备开场')
  if (activity === '正在整理回复') return t("Drafting reply", '正在整理回复')
  const render = message?.renderTasks?.filter(isRendering).at(-1)
  if (render?.stageLabel) return render.stageLabel
  if (/等待审批/.test(activity)) return t("Awaiting confirmation", '等待确认')
  if (/联网|WebSearch|WebFetch|网页/.test(activity)) return t("Looking up information", '正在查资料')
  if (renderIsReady(message)) return t("Finishing up", '成品已出，正在收尾')
  return activity ? t("Processing", '正在处理') : t("Thinking", '正在思考')
}
