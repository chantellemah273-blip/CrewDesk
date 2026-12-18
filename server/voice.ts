import { randomUUID } from 'node:crypto'
import { normalizeVoiceNames, voiceBrief, voiceEcho, voiceStopRequest, voiceTaskClaim, VOICE_SPOKEN_LIMIT } from './voice-language.js'
import { voiceSend } from './voice-socket.js'
import type { LocalVoiceAsr } from './voice-local-asr.js'
import { prepareDeepSeekSpeech, recognizeDeepSeek, recognizeFunAsr, speakDeepSeek, type VoiceRecognition } from './voice-providers.js'
import { VOICE_ID, type VoiceRecords, type VoiceTurnContext } from './voice-records.js'
import type { VoiceRound } from '../shared/voice.js'
import type { Agent } from '../shared/types.js'
import type { Store } from './store.js'
import type { WebSocket } from 'ws'

const RECONNECT_MS = 25_000
const MAX_CALL_MS = 2 * 60 * 60 * 1000
const MAX_PCM_BYTES = 60 * 32000
const MAX_ROUNDS = 1800
const MAX_AUDIO_FRAME = 6400

interface Utterance {
  id: string
  recognizer: VoiceRecognition
  abort: AbortController
  bytes: number
  lastSequence: number
  echoReference?: string
}

interface Playback {
  round: VoiceRound
  generation: number
  abort: AbortController
  sequence: number
  started: boolean
  delivered: boolean
  audible?: boolean
  warm?: ReturnType<typeof prepareDeepSeekSpeech>
}

interface Call {
  record: ReturnType<VoiceRecords['create']>
  bot: Agent
  key: string
  socket?: WebSocket
  expiry?: NodeJS.Timeout
  limit: NodeJS.Timeout
  utterance?: Utterance
  transcribing?: Utterance
  playback?: Playback
  generation: number
  lastAudio?: { at: number; text: string }
  paused?: boolean
  lastControl: number
  lastConnectedAt: number
  work: Map<string, { abort: AbortController; cancellable: boolean }>
}

export { voiceText } from './voice-language.js'

type VoiceRunner = (id: string, bot: Agent, round: VoiceRound, context: VoiceTurnContext, signal: AbortSignal) => Promise<string>

export class VoiceCalls {
  private readonly calls = new Map<string, Call>()

  constructor(private readonly store: Store, private readonly records: VoiceRecords, private readonly agents: () => Agent[],
    private readonly apiKey: () => string | undefined, private readonly run: VoiceRunner, private readonly localAsr?: LocalVoiceAsr,
    private readonly synthesize = speakDeepSeek) {}

  connect(socket: WebSocket): void {
    let call: Call | undefined
    socket.on('message', (data, binary) => {
      try {
        if (binary) {
          if (call?.socket === socket && Buffer.isBuffer(data)) this.audio(call, data)
          return
        }
        if (data.toString().length > 4096) { socket.close(1009); return }
        const message = JSON.parse(data.toString()) as Record<string, unknown>
        if (!message || typeof message !== 'object') { socket.close(1008); return }
        if (!call) call = this.join(socket, message)
        else if (call.socket === socket) this.control(call, message)
      } catch {
        voiceSend(socket, '{"type":"error","message":"语音连接处理失败"}')
        socket.close(1011)
      }
    })
    socket.on('pong', () => {
      if (call?.socket !== socket) return
      try { this.records.touch(call.record) }
      catch { this.report(call, '暂时无法保存语音记录'); socket.close(1011) }
    })
    socket.once('close', () => {
      if (call?.socket !== socket || call.record.endedAt) return
      call.socket = undefined
      call.lastConnectedAt = Date.now()
      this.stopInput(call)
      this.interrupt(call)
      call.expiry = setTimeout(() => this.finish(call!, call!.lastConnectedAt), RECONNECT_MS).unref()
    })
  }

  end(conversationId: string): void {
    const call = this.calls.get(conversationId)
    if (call) this.finish(call, Date.now())
  }

  isWorking(agentId: string): boolean {
    return [...this.calls.values()].some((call) => call.bot.id === agentId && call.work.size > 0)
  }

  activeRecordByConversation(conversationId: string): Call['record'] | undefined {
    return this.calls.get(conversationId)?.record
  }

  announceWhenIdle(conversationId: string, text: string): boolean {
    const call = this.calls.get(conversationId)
    const sentence = voiceBrief(text, 38)
    if (!sentence || !call?.socket || call.paused || call.utterance || call.transcribing || call.playback) return false
    const round: VoiceRound = { id: randomUUID(), at: Date.now(), user: '', played: [], receipts: [] }
    const play: Playback = { round, generation: call.generation, abort: new AbortController(), sequence: 0, started: false, delivered: false }
    call.playback = play
    this.send(call, { type: 'reply-start', turnId: round.id, generation: play.generation })
    void this.speak(call, play, sentence, round.at).catch(() => {
      if (!play.abort.signal.aborted) this.report(call, '任务已同步到聊天，语音播报失败')
    }).finally(() => this.endPlayback(call, play))
    return true
  }

  activeRecord(id: string): Call['record'] | undefined {
    return [...this.calls.values()].find((call) => call.record.id === id)?.record
  }

  cancel(conversationId: string): void {
    const call = this.calls.get(conversationId)
    if (!call) return
    this.interrupt(call)
    for (const work of call.work.values()) work.abort.abort()
  }

  private join(socket: WebSocket, message: Record<string, unknown>): Call | undefined {
    const reject = (text: string) => { voiceSend(socket, JSON.stringify({ type: 'error', message: text })); socket.close(1008); return undefined }
    const { callId, conversationId, botId, type } = message
    if (type !== 'start' && type !== 'resume' || typeof callId !== 'string' || !VOICE_ID.test(callId) ||
        typeof conversationId !== 'string' || typeof botId !== 'string') return reject('无效的语音会话')
    const conversation = this.store.get(conversationId)
    const bot = this.agents().find((agent) => agent.id === botId && !agent.muted)
    if (!bot || conversation?.kind !== 'dm' || conversation.memberIds.length !== 2 ||
        !conversation.memberIds.includes('user') || !conversation.memberIds.includes(botId)) return reject('请在有效的 Bot 私聊中通话')
    let call = this.calls.get(conversationId)
    if (type === 'resume') {
      if (!call || call.record.id !== callId || call.bot.id !== botId) return reject('原语音通话已结束')
      clearTimeout(call.expiry)
      if (call.socket) {
        call.socket.terminate()
        this.stopInput(call)
        this.interrupt(call)
      }
      call.socket = socket
      call.paused = false
      call.record.metrics.reconnects = (call.record.metrics.reconnects ?? 0) + 1
      this.records.touch(call.record)
    } else {
      if (call) return reject('此私聊已在另一个窗口通话')
      if (this.calls.size >= 4) return reject('当前通话数量已达上限')
      if (this.records.read(callId)) return reject('这个语音通话已结束')
      const key = this.apiKey()
      if (!key) return reject('语音服务缺少 DeepSeek API 密钥')
      const record = this.records.create(callId, conversationId, botId)
      record.device = message.device === 'ipad' ? 'ipad' : 'browser'
      const asr = process.env.VOICE_ASR
      record.asr = this.localAsr && (asr === 'sensevoice' || !asr && !process.env.DASHSCOPE_API_KEY?.trim()) ? 'sensevoice' :
        process.env.DASHSCOPE_API_KEY?.trim() && asr !== 'deepseek' ? 'fun-asr-realtime' : 'deepseek'
      this.records.save(record)
      call = { record, bot, key, socket, generation: 0, lastControl: 0, lastConnectedAt: Date.now(), work: new Map(),
        limit: setTimeout(() => {
          const active = this.calls.get(conversationId)
          if (active?.record.id === callId) this.finish(active, active.socket ? Date.now() : active.lastConnectedAt)
        }, MAX_CALL_MS).unref() }
      this.calls.set(conversationId, call)
    }
    this.send(call, { type: 'ready', generation: call.generation, asr: call.record.asr })
    return call
  }

  private control(call: Call, message: Record<string, unknown>): void {
    const { type, turnId, seq } = message
    if (message.callId !== call.record.id || typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq <= call.lastControl) return
    call.lastControl = seq
    if (type === 'hangup') { this.finish(call, Date.now()); return }
    if (type === 'unpause') { call.paused = false; return }
    if (type === 'pause') {
      call.paused = true
      this.stopInput(call)
      this.interrupt(call)
      call.record.metrics.pauses = (call.record.metrics.pauses ?? 0) + 1
      this.records.save(call.record)
      return
    }
    if (type === 'audible') {
      const play = call.playback
      if (play && !play.audible && play.round.id === turnId && play.generation === message.generation &&
          typeof message.ms === 'number' && Number.isFinite(message.ms) && message.ms >= 0 && message.ms <= 120000) {
        play.audible = true
        call.record.metrics.firstAudioMs.push(message.ms)
        this.records.save(call.record)
      }
      return
    }
    if (type === 'played' || type === 'interrupt') this.played(call, message)
    if (type === 'interrupt') {
      if (message.generation === call.generation) this.interrupt(call)
      return
    }
    if (typeof turnId !== 'string' || !VOICE_ID.test(turnId)) return
    if (type === 'speech-end' && call.utterance?.id === turnId) {
      const utterance = call.utterance
      call.utterance = undefined
      if (typeof message.voicedMs === 'number' && message.voicedMs < 100) {
        utterance.abort.abort()
        this.send(call, { type: 'endpoint', turnId })
        return
      }
      void this.transcribe(call, utterance).catch(() => this.report(call, '语音处理失败，请再说一次'))
      return
    }
    if (type !== 'speech-start' || call.paused || call.utterance || call.transcribing || call.record.rounds.some((round) => round.id === turnId)) return
    if (call.record.rounds.length >= MAX_ROUNDS) { this.finish(call, Date.now()); return }
    const abort = new AbortController()
    const dash = process.env.DASHSCOPE_API_KEY?.trim()
    const names = this.agents().map((agent) => agent.name)
    const recognizer = call.record.asr === 'sensevoice' && this.localAsr ? this.localAsr.utterance(call.key, abort.signal, names) :
      dash && call.record.asr === 'fun-asr-realtime' ? recognizeFunAsr(dash, abort.signal) : recognizeDeepSeek(call.key, abort.signal)
    const echoReference = message.nearPlayback === true && call.lastAudio && Date.now() - call.lastAudio.at <= 1000
      ? call.lastAudio.text : undefined
    call.utterance = { id: turnId, recognizer, abort, bytes: 0, lastSequence: -1, echoReference }
  }

  private audio(call: Call, frame: Buffer): void {
    const input = call.utterance
    const bytes = frame.length - 4
    if (!input || bytes < 2 || bytes > MAX_AUDIO_FRAME || bytes % 2) return
    const sequence = frame.readUInt32LE(0)
    if (sequence <= input.lastSequence || input.bytes + bytes > MAX_PCM_BYTES) return
    input.lastSequence = sequence
    input.bytes += bytes
    input.recognizer.push(frame.subarray(4))
  }

  private async transcribe(call: Call, input: Utterance): Promise<void> {
    call.transcribing = input
    this.send(call, { type: 'waiting', turnId: input.id })
    const endpoint = Date.now()
    let transcript = ''
    let needsRepeat = false
    let alternative: string | undefined
    let warm: ReturnType<typeof prepareDeepSeekSpeech> | undefined
    try {
      if (input.bytes < 3200) { input.abort.abort(); return }
      warm = prepareDeepSeekSpeech(call.key, call.bot.voiceTone ?? 'stella')
      call.record.metrics.uploadedMs += input.bytes / 32
      const result = await input.recognizer.finish()
      if (input.abort.signal.aborted) return
      call.record.metrics.asrSeconds += result.billedSeconds
      transcript = result.text.trim().slice(0, 8000)
      needsRepeat = result.needsRepeat === true
      alternative = result.alternative?.trim().slice(0, 1200)
    } catch (error) {
      if (!input.abort.signal.aborted) this.report(call, error instanceof Error ? error.message : '语音识别失败')
    } finally {
      if (!transcript) warm?.discard()
      if (call.transcribing === input) call.transcribing = undefined
      this.send(call, { type: 'endpoint', turnId: input.id })
    }
    const conversation = this.store.get(call.record.conversationId)
    if (!transcript || call.record.endedAt || !conversation || !call.socket ||
        input.echoReference && voiceEcho(transcript, input.echoReference)) { warm?.discard(); return }
    const raw = transcript
    transcript = normalizeVoiceNames(raw, this.agents().map((agent) => agent.name))
    if (call.work.size >= 4) { warm?.discard(); this.report(call, '当前有多项语音请求正在处理，请稍后再说'); return }
    this.interrupt(call)
    if (!needsRepeat && voiceStopRequest(transcript)) {
      for (const work of call.work.values()) work.abort.abort()
    }
    const round: VoiceRound = { id: input.id, at: this.store.nextMessageAt(conversation.id), user: transcript, played: [], receipts: [] }
    if (raw !== transcript) round.rawUser = raw
    if (needsRepeat) round.recognitionNeedsRepeat = true
    if (alternative) round.recognitionAlternative = alternative
    call.record.rounds.push(round)
    this.records.save(call.record)
    this.records.publish(call.record)
    const abort = new AbortController()
    const play: Playback = { round, abort: new AbortController(), generation: call.generation, sequence: 0, started: false, delivered: false, warm }
    call.playback = play
    this.send(call, { type: 'reply-start', turnId: round.id, generation: play.generation })
    const context = this.records.context(conversation, call.record, round)
    const work = { abort, cancellable: false }
    call.work.set(round.id, work)
    context.allowInterrupt = () => { work.cancellable = true }
    let early = ''
    let pending = ''
    let spoken = Promise.resolve()
    let speechError: unknown
    context.announce = (text) => {
      if (early || play.abort.signal.aborted) return
      early = voiceBrief(text)
      if (early) spoken = this.speak(call, play, early, endpoint).catch((error) => { speechError = error })
    }
    context.delta = (delta) => {
      if (early || play.abort.signal.aborted || pending.length > VOICE_SPOKEN_LIMIT) return
      pending += delta
      const sentence = /^([^\n]{2,42}?[。！？!?])(?:\s|$|[^!！?？])/u.exec(pending)?.[1]
      if (!sentence || /[<>\[\]*`]|\bhttps?:/u.test(sentence) || voiceTaskClaim(sentence)) return
      context.announce?.(sentence)
    }
    try {
      const text = needsRepeat ? '我没听准这条指令，请再说一遍。' :
        await this.run(conversation.id, call.bot, round, context, abort.signal)
      if (!context.valid()) return
      round.reply = text.slice(0, 12000)
      round.repliedAt = Date.now()
      this.records.save(call.record)
      await spoken
      if (speechError) throw speechError
      const final = early ? '' : voiceBrief(text)
      if (!play.abort.signal.aborted && call.socket && final) await this.speak(call, play, final, endpoint)
    } catch (error) {
      if (!abort.signal.aborted && !play.abort.signal.aborted) this.report(call, error instanceof Error ? error.message : '语音答复失败')
    } finally {
      warm?.discard()
      call.work.delete(round.id)
      this.endPlayback(call, play)
    }
  }

  private endPlayback(call: Call, play: Playback): void {
    if (call.playback !== play) return
    play.delivered = true
    this.send(call, { type: 'reply-end', turnId: play.round.id, generation: play.generation })
    this.clearCompletedPlayback(call, play)
  }

  private clearCompletedPlayback(call: Call, play: Playback): void {
    if (!play.delivered || play.started && play.round.played.some((segment) => !segment.complete)) return
    if (play.audible) call.lastAudio = { at: Date.now(), text: play.round.played.map((segment) => segment.text).join('') }
    call.playback = undefined
  }

  private async speak(call: Call, play: Playback, text: string, endpoint: number): Promise<void> {
    if (!call.socket || play.abort.signal.aborted || play.round.played.length) return
    const sentence = voiceBrief(text)
    if (!sentence) return
    const index = 0
    play.round.played.push({ text: sentence, ms: 0, complete: false })
    this.send(call, { type: 'segment', turnId: play.round.id, generation: play.generation, index })
    call.record.metrics.ttsCharacters += [...sentence].reduce((n, char) => n + (/\p{Script=Han}/u.test(char) ? 2 : 1), 0)
    await this.synthesize(call.key, call.bot.voiceTone ?? 'stella', sentence, play.abort.signal, (audio) => {
      if (!play.started) {
        play.started = true
        call.record.metrics.firstPcmMs.push(Date.now() - endpoint)
      }
      for (let offset = 0; offset < audio.length; offset += 16384) {
        const chunk = audio.subarray(offset, offset + 16384)
        const frame = Buffer.allocUnsafe(12 + chunk.length)
        frame.writeUInt32LE(play.generation, 0)
        frame.writeUInt32LE(play.sequence++, 4)
        frame.writeUInt32LE(index, 8)
        chunk.copy(frame, 12)
        if (!voiceSend(call.socket, frame)) { play.abort.abort(); break }
      }
    }, play.warm)
    play.warm = undefined
    this.send(call, { type: 'segment-end', turnId: play.round.id, generation: play.generation, index })
    if (this.records.read(call.record.id)) this.records.save(call.record)
  }

  private played(call: Call, message: Record<string, unknown>): void {
    const play = call.playback
    if (!play || play.generation !== message.generation || play.round.id !== message.turnId) return
    if (message.type === 'interrupt' && typeof message.stopMs === 'number' && message.stopMs >= 0 && message.stopMs <= 2000) {
      call.record.metrics.interruptsMs.push(message.stopMs)
    }
    const progress = Array.isArray(message.progress) ? message.progress.slice(0, 7) : [message]
    for (const item of progress) {
      if (!item || !Number.isInteger(item.index) || typeof item.ms !== 'number' || !Number.isFinite(item.ms)) continue
      const segment = play.round.played[item.index]
      if (segment) {
        segment.ms = Math.max(segment.ms, Math.min(60000, item.ms))
        if (item.complete === true) segment.complete = true
      }
    }
    this.records.save(call.record)
    this.clearCompletedPlayback(call, play)
  }

  private interrupt(call: Call): void {
    const play = call.playback
    if (play) {
      if (play.audible) call.lastAudio = { at: Date.now(), text: play.round.played.map((item) => item.text).join('') }
      if (!play.delivered || play.round.played.some((item) => !item.complete)) play.round.interrupted = true
      play.abort.abort()
      play.warm?.discard()
      call.playback = undefined
      const work = call.work.get(play.round.id)
      if (work?.cancellable) work.abort.abort()
      if (this.records.read(call.record.id)) this.records.save(call.record)
    }
    call.generation++
    this.send(call, { type: 'reset', generation: call.generation })
  }

  private stopInput(call: Call): void {
    call.utterance?.abort.abort()
    call.transcribing?.abort.abort()
    call.utterance = undefined
    call.transcribing = undefined
  }

  private finish(call: Call, at: number): void {
    if (call.record.endedAt) return
    clearTimeout(call.expiry)
    clearTimeout(call.limit)
    this.stopInput(call)
    this.interrupt(call)
    this.calls.delete(call.record.conversationId)
    try {
      this.records.finish(call.record, at)
      this.send(call, { type: 'ended' })
    } catch { this.report(call, '暂时无法保存结束记录') }
    call.socket?.close(1000)
    call.socket = undefined
  }

  private send(call: Call, message: object): void {
    voiceSend(call.socket, JSON.stringify({ ...message, callId: call.record.id }))
  }

  private report(call: Call, message: string): void {
    call.record.metrics.failures++
    this.send(call, { type: 'notice', message: message.replace(/(Bearer\s+|sk-)[\w.-]+/gi, '[已隐藏]').slice(0, 180) })
  }
}
