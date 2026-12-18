import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { voiceDuration, type VoiceReceipt, type VoiceRecord, type VoiceRound, type VoiceSearchHit } from '../shared/voice.js'
import type { Attachment, Conversation, Message, Routine } from '../shared/types.js'
import { emit } from './events.js'
import { JsonWrites, replaceJson } from './json-writes.js'
import type { Store } from './store.js'

export const VOICE_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i

export interface VoiceTurnContext {
  id: string
  history: Message[]
  clarificationFor?: string
  receipt: (receipt: VoiceReceipt) => void
  known: (id: string) => VoiceReceipt | undefined
  valid: () => boolean
  clarify: (id: string) => void
  render: (message: Message) => void
  delta?: (text: string) => void
  allowInterrupt?: () => void
  announce?: (text: string) => void
  recentReceipts: () => { receipt: VoiceReceipt; at: number; subject: string }[]
}

export function voiceWriteId(roundId: string, kind: string, fields: unknown[]): string {
  return 'voice-' + createHash('sha256').update(JSON.stringify([roundId, kind, ...fields])).digest('hex').slice(0, 32)
}

export function voiceResultMessageId(receiptId: string): string { return 'voice-result-' + receiptId }

interface StoredVoice extends VoiceRecord { lastConnectedAt: number }

function voiceAttachments(record: VoiceRecord): Attachment[] {
  return record.rounds.flatMap((round) => round.receipts.flatMap((receipt) => receipt.attachments ?? []))
}

export class VoiceRecords {
  private readonly dir: string
  private readonly pendingRecords = new Map<string, StoredVoice>()
  private readonly writes = new JsonWrites(250, (id, durable) => {
    const record = this.pendingRecords.get(id)
    if (!record) return
    replaceJson(this.file(id), JSON.stringify(record), durable, 0o600)
    this.pendingRecords.delete(id)
  }, 'voice-records')

  constructor(dataDir: string, private readonly store: Store, private readonly routine: (id: string) => Routine | undefined = () => undefined) {
    this.dir = path.join(dataDir, 'voice')
    mkdirSync(this.dir, { recursive: true })
    for (const [, record] of this.savedRecords()) {
      let changed = false
      for (const round of record.rounds) {
        for (const receipt of round.receipts) {
          if (receipt.status === 'scheduled' && (receipt.kind === 'handoff' || receipt.kind === 'render' || receipt.kind === 'research')) {
            receipt.status = 'unconfirmed'
            changed = true
          }
        }
      }
      if (changed) this.save(record)
      if (!record.endedAt) this.finish(record, record.lastConnectedAt)
      else this.publish(record)
    }
  }

  create(id: string, conversationId: string, botId: string): StoredVoice {
    const now = Date.now()
    const record: StoredVoice = { id, conversationId, botId, startedAt: now, lastConnectedAt: now, rounds: [],
      metrics: { uploadedMs: 0, asrSeconds: 0, ttsCharacters: 0, failures: 0, firstAudioMs: [], firstPcmMs: [], interruptsMs: [] } }
    this.save(record, true)
    return record
  }

  read(id: string): StoredVoice | undefined {
    if (!VOICE_ID.test(id)) return undefined
    const pending = this.pendingRecords.get(id)
    if (pending) return structuredClone(pending)
    try { return JSON.parse(readFileSync(this.file(id), 'utf8')) as StoredVoice }
    catch { return undefined }
  }

  touch(record: StoredVoice): void {
    if (record.endedAt) return
    record.lastConnectedAt = Date.now()
    this.save(record)
  }

  save(record: StoredVoice, durable = false): void {
    this.pendingRecords.set(record.id, record)
    this.writes.schedule(record.id)
    if (durable) this.writes.flush(record.id)
  }

  flushAll(): void {
    this.writes.flushAll()
  }

  finish(record: StoredVoice, at: number): void {
    if (record.endedAt) return
    record.endedAt = Math.max(record.startedAt, at)
    if (record.rounds.length) {
      this.save(record, true)
      this.publish(record)
    } else this.remove(record.id)
  }

  publish(record: VoiceRecord): void {
    const conversation = this.store.get(record.conversationId)
    if (!conversation || !record.rounds.length ||
        record.rounds.at(-1)!.at <= Math.max(conversation.contextClearedAt ?? -1, conversation.botContextClearedAt?.[record.botId] ?? -1)) return
    const existing = conversation.messages.find((m) => m.id === record.id)
    if (existing && (!existing.voiceCall?.active || !record.endedAt)) return
    const durationMs = record.endedAt ? record.endedAt - record.startedAt : 0
    const patch = { status: 'done' as const, text: record.endedAt ? '语音通话 · ' + voiceDuration(durationMs) : '语音通话中',
      voiceCall: { durationMs, ...(record.endedAt ? {} : { active: true as const }) } }
    const message: Message = existing ? this.store.updateMessage(conversation.id, record.id, patch)! :
      { ...patch, id: record.id, conversationId: conversation.id, authorId: record.botId, createdAt: this.store.nextMessageAt(conversation.id) }
    if (!existing) this.store.addMessage(conversation.id, message)
    emit({ type: 'message:done', message })
  }

  detail(conversation: Conversation, id: string): VoiceRecord | undefined {
    if (!conversation.messages.some((m) => m.id === id && m.voiceCall)) return undefined
    const record = this.read(id)
    if (record?.conversationId !== conversation.id) return undefined
    for (const round of record.rounds) {
      for (const receipt of round.receipts) {
        if ((receipt.kind === 'research' || receipt.kind === 'handoff') && ['scheduled', 'unconfirmed'].includes(receipt.status)) {
          const message = conversation.messages.find((item) => item.id === voiceResultMessageId(receipt.id))
          if (message) Object.assign(receipt, { status: message.status === 'done' ? 'completed' : 'failed',
            chatMessageId: message.id, completedAt: message.createdAt, text: message.text,
            citations: message.citations, attachments: message.attachments, media: message.media })
        }
        if (receipt.kind === 'handoff' && ['scheduled', 'unconfirmed'].includes(receipt.status) && receipt.conversationId && receipt.messageId) {
          const thread = this.store.get(receipt.conversationId)
          const request = thread?.messages.find((m) => m.id === receipt.messageId)
          // The target turn persists the request association even if the source callback was lost.
          const result = request && thread?.messages.findLast((m) => m.handoffSourceId === request.id && m.authorId === receipt.botId && m.status === 'done')
          if (result) Object.assign(receipt, { status: 'completed', resultId: result.id, text: result.text, citations: result.citations, attachments: result.attachments, media: result.media })
        }
        if (receipt.kind === 'group' && receipt.status === 'unconfirmed' && receipt.conversationId) {
          const group = this.store.get(receipt.conversationId)
          if (group?.kind === 'group') Object.assign(receipt, { status: 'completed', memberIds: group.memberIds,
            openingMessageId: group.messages.find((m) => m.id === group.id + '-opening')?.id })
        }
        if (receipt.kind === 'routine' && receipt.status === 'unconfirmed' && receipt.routineId) {
          const routine = this.routine(receipt.routineId)
          if (routine) Object.assign(receipt, { status: 'scheduled', nextRunAt: routine.nextRunAt, timeZone: routine.timeZone })
        }
      }
    }
    return record
  }

  search(needle: string): VoiceSearchHit[] {
    const ordered = this.store.list().flatMap((conversation) => conversation.messages.filter((m) => m.voiceCall)
      .map((message) => ({ conversation, message }))).sort((a, b) => b.message.createdAt - a.message.createdAt)
    const hits: VoiceSearchHit[] = []
    for (const { conversation, message } of ordered.slice(0, 400)) {
      const detail = this.detail(conversation, message.id)
      if (!detail) continue
      const fields = detail.rounds.flatMap((round) => [round.user, round.reply ?? '', ...round.receipts.flatMap((item) => [item.label, item.text ?? ''])])
      const text = fields.find((item) => item.toLowerCase().includes(needle))
      if (!text) continue
      const index = text.toLowerCase().indexOf(needle)
      hits.push({ conversationId: conversation.id, messageId: message.id, at: message.createdAt,
        snippet: text.slice(Math.max(0, index - 32), index + 75).replace(/\s+/g, ' ') })
      if (hits.length >= 24) break
    }
    return hits
  }

  purge(conversationId: string): { removed: Attachment[]; retained: Attachment[] } {
    const removed: Attachment[] = []
    const retained: Attachment[] = []
    for (const [id, record] of this.savedRecords()) {
      const drop = record.conversationId === conversationId
      const target = drop ? removed : retained
      target.push(...voiceAttachments(record))
      if (drop) this.remove(id)
    }
    return { removed, retained }
  }

  retainedAttachments(): Attachment[] {
    const retained: Attachment[] = []
    for (const [, record] of this.savedRecords()) retained.push(...voiceAttachments(record))
    return retained
  }

  purgeBot(botId: string, conversationIds: ReadonlySet<string>, routines: Routine[],
    activeRecord: (id: string) => StoredVoice | undefined): { removed: Attachment[]; retained: Attachment[] } {
    const removed: Attachment[] = []
    const retained: Attachment[] = []
    const routineIds = new Set(routines.map((routine) => routine.id))
    for (const [id, record] of this.savedRecords(activeRecord)) {
      const drop = record.botId === botId || conversationIds.has(record.conversationId)
      let changed = false
      for (const round of record.rounds) {
        round.receipts = round.receipts.filter((receipt) => {
          if (drop || receipt.botId === botId || receipt.conversationId && conversationIds.has(receipt.conversationId) ||
              receipt.routineId && routineIds.has(receipt.routineId)) {
            removed.push(...(receipt.attachments ?? []))
            changed = true
            return false
          }
          if (receipt.memberIds?.includes(botId)) {
            receipt.memberIds = receipt.memberIds.filter((id) => id !== botId)
            changed = true
          }
          retained.push(...(receipt.attachments ?? []))
          return true
        })
      }
      if (drop) this.remove(id)
      else if (changed) this.save(record)
    }
    return { removed, retained }
  }

  history(conversation: Conversation, active: StoredVoice): Message[] {
    return this.historyForChat(conversation, active, 32).slice(-64)
  }

  historyForChat(conversation: Conversation, active?: VoiceRecord, activeLimit = 8): Message[] {
    const ids = new Set(conversation.messages.map((message) => message.id))
    const previous = conversation.messages.filter((m) => m.voiceCall && !m.voiceCall.active && m.id !== active?.id).slice(-4)
      .flatMap((message) => {
        const record = this.detail(conversation, message.id)
        return record?.rounds.slice(-8).flatMap((round) => voiceMessages(record, round, ids)) ?? []
      })
    return active?.conversationId === conversation.id
      ? [...previous, ...active.rounds.slice(-activeLimit).flatMap((round) => voiceMessages(active, round, ids))] : previous
  }

  context(conversation: Conversation, record: StoredVoice, round: VoiceRound): VoiceTurnContext {
    const valid = () => {
      const live = this.store.get(record.conversationId)
      return !!live?.memberIds.includes(record.botId) &&
        round.at > Math.max(live.contextClearedAt ?? -1, live.botContextClearedAt?.[record.botId] ?? -1) &&
        (this.pendingRecords.has(record.id) || existsSync(this.file(record.id)))
    }
    const receipt = (next: VoiceReceipt) => {
      if (!valid()) return
      const index = round.receipts.findIndex((item) => item.id === next.id)
      if (index >= 0) round.receipts[index] = next
      else round.receipts.push(next)
      this.save(record)
    }
    const previous = record.rounds.at(-2)
    return {
      id: record.id,
      history: this.history(conversation, record),
      clarificationFor: previous?.clarificationFor,
      receipt,
      recentReceipts: () => {
        const live = this.store.get(conversation.id)
        if (!live) return []
        const cutoff = Math.max(live.contextClearedAt ?? 0, live.botContextClearedAt?.[record.botId] ?? 0)
        const earlier = live.messages.filter((m) => m.voiceCall && m.id !== record.id).slice(-4).flatMap((m) => this.detail(live, m.id)?.rounds ?? [])
        return [...earlier, ...record.rounds].filter((item) => item.id !== round.id && item.at > cutoff && item.at <= round.at)
          .slice(-20).flatMap((item) => item.receipts.map((receipt) => ({ receipt, at: item.at, subject: item.user })))
      },
      known: (id) => round.receipts.find((item) => item.id === id),
      valid,
      clarify: (id) => { round.clarificationFor = id; if (valid()) this.save(record) },
      render: (message) => {
        if (!valid()) return
        const complete = message.status === 'done'
        const chat = this.store.get(conversation.id)!
        const publish = complete && !!(message.media?.length || message.renderTasks?.some((task) => task.media))
        if (publish && !chat.messages.some((item) => item.id === message.id)) {
          const done = { ...message, createdAt: this.store.nextMessageAt(conversation.id) }
          this.store.addMessage(conversation.id, done)
          emit({ type: 'message:done', message: done })
        }
        receipt({ id: message.id, kind: 'render', label: 'MiniMaxH3 制作', chatMessageId: publish ? message.id : undefined,
          status: complete ? 'completed' : message.status === 'error' ? 'failed' : 'scheduled',
          renderTasks: message.renderTasks, media: message.media, attachments: message.attachments, text: message.text })
      },
    }
  }

  private *savedRecords(activeRecord?: (id: string) => StoredVoice | undefined): IterableIterator<[string, StoredVoice]> {
    const ids = new Set([...this.pendingRecords.keys(), ...readdirSync(this.dir)
      .filter((file) => file.endsWith('.json')).map((file) => file.slice(0, -5))])
    for (const id of ids) {
      const record = activeRecord?.(id) ?? this.read(id)
      if (record) yield [id, record]
    }
  }

  private remove(id: string): void {
    const file = this.file(id)
    rmSync(file, { force: true })
    this.writes.discard(id)
    this.pendingRecords.delete(id)
    rmSync(file + '.tmp', { force: true })
  }

  private file(id: string): string { return path.join(this.dir, id + '.json') }
}

function voiceMessages(record: VoiceRecord, round: VoiceRound, chatIds: ReadonlySet<string>): Message[] {
  const { conversationId } = record
  const messages: Message[] = [{ id: round.id, conversationId, authorId: 'user', text: round.user, createdAt: round.at, status: 'done' }]
  const spoken = round.played.filter((item) => item.ms > 0).map((item) => item.complete ? item.text : item.text + '（这句播报中断）').join('')
  const heard = round.interrupted ? spoken || (round.reply && '（已生成，播报尚未开始）' + round.reply) : round.reply
  const actions = round.receipts.filter((item) => item.status === 'completed' || item.status === 'scheduled')
    .map((item) => {
      const prefix = '[' + item.label + ' ' + (item.status === 'completed' ? '已完成' : '已安排') + ']'
      const detail = item.status === 'completed' && (!item.chatMessageId || !chatIds.has(item.chatMessageId)) ? item.text : undefined
      return detail ? prefix + ' ' + detail.slice(0, 1500) : prefix
    }).join('\n')
  const text = [heard, actions].filter(Boolean).join('\n')
  if (text) messages.push({ id: round.id + '-reply', conversationId, authorId: record.botId, text,
    createdAt: round.repliedAt ?? round.at + 1, status: 'done', routineClarificationFor: round.clarificationFor })
  return messages
}
