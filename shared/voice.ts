import type { Attachment, Citation, MessageMedia, RenderTask } from './types.js'

export type VoiceTone = 'stella' | 'tide'
export type VoicePhase = 'connecting' | 'listening' | 'waiting' | 'speaking'

export interface VoiceReceipt {
  id: string
  kind: 'handoff' | 'routine' | 'group' | 'render' | 'research'
  label: string
  status: 'unconfirmed' | 'scheduled' | 'completed' | 'failed' | 'cancelled'
  conversationId?: string
  messageId?: string
  resultId?: string
  chatMessageId?: string
  completedAt?: number
  citations?: Citation[]
  routineId?: string
  nextRunAt?: number
  timeZone?: string
  memberIds?: string[]
  openingMessageId?: string
  botId?: string
  text?: string
  renderTasks?: RenderTask[]
  media?: MessageMedia[]
  attachments?: Attachment[]
}

export interface VoiceRound {
  id: string
  at: number
  user: string
  rawUser?: string
  recognitionAlternative?: string
  recognitionNeedsRepeat?: boolean
  reply?: string
  repliedAt?: number
  interrupted?: boolean
  played: { text: string; ms: number; complete: boolean }[]
  receipts: VoiceReceipt[]
  clarificationFor?: string
}

export interface VoiceRecord {
  id: string
  conversationId: string
  botId: string
  startedAt: number
  endedAt?: number
  device?: 'ipad' | 'browser'
  asr?: 'sensevoice' | 'fun-asr-realtime' | 'deepseek'
  rounds: VoiceRound[]
  metrics: { uploadedMs: number; asrSeconds: number; ttsCharacters: number; failures: number; firstAudioMs: number[]; firstPcmMs: number[]; interruptsMs: number[];
    reconnects?: number; pauses?: number }
}

export interface VoiceSearchHit { conversationId: string; messageId: string; snippet: string; at: number }

export function voiceDuration(ms: number): string {
  const total = Math.floor(Math.max(0, ms) / 1000)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor(total / 60) % 60
  return [hours ? `${hours} 小时` : '', minutes ? `${minutes} 分` : '', `${total % 60} 秒`].filter(Boolean).join(' ')
}
