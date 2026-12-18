import { t } from './locale.js'
import type { VoicePhase } from '../../shared/voice'
import { isIPad } from './platform'

const AUDIO_BUFFER_LIMIT = 256 * 1024
const PREROLL_FRAMES = 18
const PLAYBACK_BATCH_BYTES = 4800

interface CaptureFrame { pcm: ArrayBuffer; level: number }
interface Segment {
  index: number
  total: number
  played: number
  pending: number
  sealed: boolean
  buffer: Uint8Array[]
  bytes: number
}

export interface VoiceTarget { conversationId: string; botId: string }

export class BrowserVoiceCall {
  private id = crypto.randomUUID()
  private context = new AudioContext({ latencyHint: 'interactive' })
  private analyser = this.context.createAnalyser()
  private socket?: WebSocket
  private stream?: MediaStream
  private microphone?: MediaStreamAudioSourceNode
  private capture?: AudioWorkletNode
  private ready = false
  private connectedOnce = false
  private stopped = false
  private paused = false
  private retryAt = 0
  private missed = 0
  private retry?: number
  private handshake?: number
  private animation?: number
  private turn?: string
  private transcribing = false
  private generation = 0
  private sequence = 0
  private audioSequence = 0
  private receivedSequence = -1
  private replyTurn?: string
  private nextAudioAt = 0
  private replyEnded = false
  private readonly chunks = new Map<AudioBufferSourceNode, { segment: Segment; start: number; seconds: number }>()
  private readonly segments = new Map<number, Segment>()
  private preroll: ArrayBuffer[] = []
  private loud = 0
  private silence = 0
  private frames = 0
  private voicedFrames = 0
  private baseline = .003
  private phase: VoicePhase = 'connecting'
  private levelBuffer = new Float32Array(128)
  private lastLevelAt = 0
  private playbackRms = 0
  private lastPlaybackAt = 0
  private lastVoicedAt = 0
  private endpointAt = 0
  private audioMeasured = false

  constructor(readonly target: VoiceTarget, private readonly state: (phase: VoicePhase | undefined, energy?: number) => void,
    private readonly error: (message: string) => void, private readonly onEnd: () => void) {
    this.analyser.fftSize = this.levelBuffer.length
    this.analyser.connect(this.context.destination)
  }

  async start(): Promise<void> {
    this.setPhase('connecting')
    // Both operations start in the original button gesture (including Safari/PWA).
    const unlock = this.context.resume().catch(() => {})
    try {
      const media = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true,
        noiseSuppression: true, autoGainControl: true } })
      if (this.stopped) { media.getTracks().forEach((track) => track.stop()); return }
      this.stream = media
      await unlock
      if (!this.context.audioWorklet) throw new Error(t("This browser cannot capture call audio", '当前浏览器无法采集通话音频'))
      await this.context.audioWorklet.addModule('/voice-capture.js')
      if (this.stopped) return
      this.capture = new AudioWorkletNode(this.context, 'voice-capture', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] })
      this.capture.port.onmessage = ({ data }: MessageEvent<CaptureFrame>) => this.input(data)
      this.capture.connect(this.context.destination)
      this.bindMicrophone()
      document.addEventListener('visibilitychange', this.visibility)
      window.addEventListener('pagehide', this.end)
      window.addEventListener('online', this.reopen)
      navigator.mediaDevices.addEventListener('devicechange', this.deviceChange)
      this.connect()
    } catch (error) {
      if (this.stopped) return
      this.fail(error instanceof DOMException && ['NotAllowedError', 'SecurityError'].includes(error.name) ? t("The browser has not granted microphone access.", '浏览器未允许访问麦克风。') :
        error instanceof DOMException && ['NotFoundError', 'NotReadableError'].includes(error.name) ? t("No microphone available.", '找不到可用的麦克风。') : t("Unable to open call audio.", '无法打开通话音频。'))
    }
  }

  readonly end = (): void => {
    if (this.stopped) return
    this.reportPlayback('interrupt')
    this.control('hangup')
    this.dispose()
  }

  private connect(): void {
    if (this.stopped || this.paused || this.socket) return
    const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:'
    const socket = new WebSocket(scheme + '//' + location.host + '/api/voice/socket')
    this.socket = socket
    socket.binaryType = 'arraybuffer'
    this.handshake = window.setTimeout(() => socket.close(), 8000)
    socket.onopen = () => socket.send(JSON.stringify({ type: this.connectedOnce ? 'resume' : 'start', callId: this.id,
      device: isIPad ? 'ipad' : 'browser', ...this.target }))
    socket.onmessage = ({ data }) => {
      if (this.socket !== socket || this.stopped) return
      if (typeof data === 'string') {
        try { this.receive(JSON.parse(data)) } catch { this.fail(t("The voice connection returned invalid data.", '语音连接返回了无效数据。')) }
      } else if (data instanceof ArrayBuffer) this.play(data)
    }
    socket.onclose = (event) => {
      if (this.socket !== socket || this.stopped) return
      window.clearTimeout(this.handshake)
      this.socket = undefined
      this.ready = false
      this.resetInput()
      this.stopPlayback()
      if (event.code === 1008 && event.reason === 'Login expired') { this.fail(t("Your login has expired; sign in again to make a call.", '登录已失效，请重新登录后通话。')); return }
      if (!this.connectedOnce) {
        void fetch('/api/state', { cache: 'no-store', signal: AbortSignal.timeout(4000) }).then((response) =>
          this.fail(response.status === 401 ? t("Your login has expired; sign in again to make a call.", '登录已失效，请重新登录后通话。') : t("Unable to connect to voice; check your network or try again.", '无法连接语音，请检查网络或重试。')))
          .catch(() => this.fail(t("Unable to connect to voice; check your network or try again.", '无法连接语音，请检查网络或重试。')))
        return
      }
      this.retryAt ||= Date.now() + 23000
      this.setPhase('connecting')
      this.scheduleRetry()
    }
  }

  private scheduleRetry(): void {
    window.clearTimeout(this.retry)
    if (this.stopped || this.paused) return
    if (Date.now() >= this.retryAt) { this.fail(t("Voice reconnection timed out.", '语音重连已超时。')); return }
    this.retry = window.setTimeout(() => this.connect(), Math.min(2200, 300 * 2 ** this.missed++))
  }

  private receive(message: Record<string, unknown>): void {
    const { type, generation, turnId } = message
    if (type === 'error') { this.fail(String(message.message ?? t("Voice connection failed.", '语音连接失败。'))); return }
    if (message.callId !== this.id) return
    if (type === 'notice') { this.error(String(message.message ?? t("Voice processing failed.", '语音处理失败。'))); return }
    if (type === 'ended') { this.dispose(); return }
    if (type === 'ready') {
      window.clearTimeout(this.handshake)
      this.ready = true
      this.connectedOnce = true
      this.retryAt = 0
      this.missed = 0
      this.generation = Number(generation)
      if (this.paused) this.control('pause')
      else this.setPhase('listening')
      return
    }
    if (type === 'endpoint' && turnId === this.turn) {
      const preroll = this.preroll
      this.resetInput()
      this.preroll = preroll
      this.setPhase('listening')
      return
    }
    if (type === 'waiting') { this.setPhase('waiting'); return }
    if (type === 'reset' && Number(generation) >= this.generation) {
      this.stopPlayback()
      this.generation = Number(generation)
      this.setPhase(this.transcribing ? 'waiting' : 'listening')
      return
    }
    if (generation !== this.generation || typeof turnId !== 'string') return
    if (type === 'reply-start') {
      this.replyTurn = turnId
      this.audioMeasured = false
      this.setPhase('waiting')
    }
    if (type === 'segment' && typeof message.index === 'number') {
      this.replyTurn = turnId
      this.segments.set(message.index, { index: message.index, total: 0, played: 0, pending: 0, sealed: false, buffer: [], bytes: 0 })
    } else if (type === 'segment-end' && typeof message.index === 'number') {
      const segment = this.segments.get(message.index)
      if (segment) { this.queueSegment(segment); segment.sealed = true; this.segmentProgress(segment) }
    } else if (type === 'reply-end') {
      this.replyEnded = true
      if (!this.chunks.size) { this.stopPlayback(); this.setPhase('listening') }
    }
  }

  private input({ pcm, level }: CaptureFrame): void {
    if (!this.ready || this.paused || !this.socket || this.stopped) return
    if (this.transcribing) { this.rememberInput(pcm); return }
    const playing = this.chunks.size > 0
    const nearPlayback = playing || this.lastPlaybackAt > 0 && performance.now() - this.lastPlaybackAt < 160
    const echoFloor = nearPlayback ? Math.max(.020, Math.min(.050, this.playbackRms * .4)) : 0
    const threshold = Math.max(.009, Math.min(.038, this.baseline * 3.5), echoFloor)
    const voiced = level > threshold
    if (voiced) this.lastVoicedAt = performance.now()
    if (!voiced && !this.turn && !this.chunks.size) this.baseline = this.baseline * .98 + level * .02
    if (!this.turn) {
      this.rememberInput(pcm)
      this.loud = voiced ? this.loud + 1 : 0
      if (this.loud < (playing ? 4 : 3)) return
      const start = performance.now()
      if (this.replyTurn || this.phase === 'waiting') {
        this.reportPlayback('interrupt', start)
        this.generation++
      }
      this.turn = crypto.randomUUID()
      this.setPhase('listening')
      this.control('speech-start', { turnId: this.turn, nearPlayback })
      const leadIn = nearPlayback ? this.preroll.slice(-9) : this.preroll
      for (const frame of leadIn) this.sendPcm(frame)
      this.preroll = []
      this.frames = leadIn.length
      this.voicedFrames = this.loud
      return
    }
    this.sendPcm(pcm)
    this.frames++
    if (voiced) this.voicedFrames++
    this.silence = voiced ? 0 : this.silence + 1
    const pauseFrames = this.voicedFrames >= 32 ? 32 : 24
    if (this.silence >= pauseFrames || this.frames >= 2850) {
      this.endpointAt = this.lastVoicedAt
      this.transcribing = true
      this.control('speech-end', { turnId: this.turn, voicedMs: this.voicedFrames * 20 })
      this.setPhase('waiting')
    }
  }

  private rememberInput(pcm: ArrayBuffer): void {
    this.preroll.push(pcm)
    if (this.preroll.length > PREROLL_FRAMES) this.preroll.shift()
  }

  private control(type: string, data: object = {}): void {
    if (this.socket?.readyState !== WebSocket.OPEN) return
    this.socket.send(JSON.stringify({ type, callId: this.id, seq: ++this.sequence, ...data }))
  }

  private sendPcm(pcm: ArrayBuffer): void {
    const socket = this.socket
    if (socket?.readyState !== WebSocket.OPEN) return
    if (socket.bufferedAmount > AUDIO_BUFFER_LIMIT) { socket.close(); return }
    const frame = new Uint8Array(pcm.byteLength + 4)
    new DataView(frame.buffer).setUint32(0, this.audioSequence++, true)
    frame.set(new Uint8Array(pcm), 4)
    socket.send(frame)
  }

  private play(frame: ArrayBuffer): void {
    if (frame.byteLength <= 12 || (frame.byteLength - 12) % 2 || this.paused) return
    const header = new DataView(frame)
    const generation = header.getUint32(0, true)
    const seq = header.getUint32(4, true)
    const segment = this.segments.get(header.getUint32(8, true))
    if (generation !== this.generation || seq <= this.receivedSequence || !segment) return
    this.receivedSequence = seq
    const pcm = new Uint8Array(frame, 12)
    segment.buffer.push(pcm)
    segment.bytes += pcm.length
    if (segment.bytes >= PLAYBACK_BATCH_BYTES || this.nextAudioAt - this.context.currentTime < .075) this.queueSegment(segment)
  }

  private queueSegment(segment: Segment): void {
    if (!segment.bytes) return
    const now = this.context.currentTime
    if (this.nextAudioAt - now > 55 || this.chunks.size >= 620) {
      this.reportPlayback('interrupt')
      this.generation++
      this.error(t("Voice playback queue is full.", '语音播放队列已满。'))
      return
    }
    const pcm = new Uint8Array(segment.bytes)
    let offset = 0
    for (const frame of segment.buffer) { pcm.set(frame, offset); offset += frame.length }
    segment.buffer = []
    segment.bytes = 0
    const header = new DataView(pcm.buffer)
    const samples = pcm.byteLength / 2
    const buffer = this.context.createBuffer(1, samples, 24000)
    const floats = buffer.getChannelData(0)
    for (let index = 0; index < samples; index++) floats[index] = header.getInt16(index * 2, true) / 32768
    const source = this.context.createBufferSource()
    source.buffer = buffer
    source.connect(this.analyser)
    const start = Math.max(now + .025, this.nextAudioAt)
    this.nextAudioAt = start + buffer.duration
    segment.total += buffer.duration
    segment.pending++
    this.chunks.set(source, { segment, start, seconds: buffer.duration })
    source.onended = () => {
      if (!this.chunks.delete(source)) return
      segment.pending--
      segment.played += buffer.duration
      this.segmentProgress(segment)
      source.disconnect()
      if (!this.chunks.size) {
        const ended = this.replyEnded
        if (ended) this.stopPlayback()
        this.setPhase(ended ? 'listening' : 'waiting')
      }
    }
    source.start(start)
    if (this.animation === undefined) this.animation = requestAnimationFrame(this.energy)
  }

  private readonly energy = (at: number): void => {
    this.animation = undefined
    if (!this.chunks.size) return
    if (at - this.lastLevelAt > 65) {
      this.lastLevelAt = at
      this.analyser.getFloatTimeDomainData(this.levelBuffer)
      const rms = Math.sqrt(this.levelBuffer.reduce((sum, value) => sum + value * value, 0) / this.levelBuffer.length)
      this.playbackRms = rms
      if (rms > .001) this.lastPlaybackAt = at
      if (rms > .001 || this.phase === 'speaking') {
        if (!this.audioMeasured && this.replyTurn && this.endpointAt) {
          this.audioMeasured = true
          this.control('audible', { turnId: this.replyTurn, generation: this.generation, ms: Math.round(at - this.endpointAt) })
        }
        this.phase = 'speaking'
        this.state('speaking', Math.min(1, rms * 6))
      }
    }
    this.animation = requestAnimationFrame(this.energy)
  }

  private segmentProgress(segment: Segment): void {
    if (!segment.sealed || segment.pending) return
    this.control('played', { turnId: this.replyTurn, generation: this.generation, index: segment.index,
      ms: Math.round(segment.played * 1000), complete: true })
  }

  private reportPlayback(type: 'interrupt', detectedAt?: number): void {
    const now = this.context.currentTime
    const playing = [...this.chunks.values()].some((chunk) => chunk.start <= now)
    const progress = [...this.segments.values()].map((segment) => {
      let seconds = segment.played
      for (const chunk of this.chunks.values()) if (chunk.segment === segment) seconds += Math.max(0, Math.min(chunk.seconds, now - chunk.start))
      return { index: segment.index, ms: Math.round(seconds * 1000), complete: segment.sealed && seconds + .001 >= segment.total }
    })
    const turnId = this.replyTurn
    this.stopPlayback()
    this.control(type, { turnId, generation: this.generation, progress, ...(playing && detectedAt !== undefined ? { stopMs: performance.now() - detectedAt } : {}) })
  }

  private stopPlayback(): void {
    if (this.animation !== undefined) cancelAnimationFrame(this.animation)
    this.animation = undefined
    for (const source of this.chunks.keys()) { source.onended = null; source.stop(); source.disconnect() }
    this.chunks.clear()
    this.segments.clear()
    this.replyTurn = undefined
    this.replyEnded = false
    this.receivedSequence = -1
    this.nextAudioAt = 0
    this.playbackRms = 0
  }

  private resetInput(): void {
    this.turn = undefined
    this.transcribing = false
    this.loud = 0
    this.frames = 0
    this.voicedFrames = 0
    this.silence = 0
    this.preroll = []
  }

  private bindMicrophone(): void {
    if (!this.stream || !this.capture) return
    this.microphone?.disconnect()
    this.microphone = this.context.createMediaStreamSource(this.stream)
    this.microphone.connect(this.capture)
    for (const track of this.stream.getAudioTracks()) track.onended = this.deviceChange
  }

  private readonly deviceChange = (): void => {
    if (this.stopped || this.paused || !this.stream || this.stream.getAudioTracks().some((track) => track.readyState === 'live')) return
    this.control('pause')
    this.resetInput()
    void navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true,
      noiseSuppression: true, autoGainControl: true } }).then((stream) => {
      if (this.stopped) { stream.getTracks().forEach((track) => track.stop()); return }
      this.stream = stream
      this.bindMicrophone()
      if (this.paused) stream.getTracks().forEach((track) => { track.enabled = false })
      else this.control('unpause')
    }).catch(() => this.fail(t("Unable to restore the microphone after switching audio devices.", '更换音频设备后无法恢复麦克风。')))
  }

  private readonly reopen = (): void => {
    if (!this.socket && !this.paused && !this.stopped && this.connectedOnce) this.scheduleRetry()
  }

  private readonly visibility = (): void => {
    this.paused = document.visibilityState === 'hidden'
    this.stream?.getAudioTracks().forEach((track) => { track.enabled = !this.paused })
    if (this.paused) {
      this.reportPlayback('interrupt')
      this.control('pause')
      this.resetInput()
      this.setPhase('connecting')
      void this.context.suspend().catch(() => {})
    } else {
      this.control('unpause')
      this.deviceChange()
      void this.context.resume().then(() => {
        if (this.ready) this.setPhase('listening')
        else this.reopen()
      }).catch(() => this.fail(t("Unable to resume voice playback after returning to the foreground.", '回到前台后无法恢复语音播放。')))
    }
  }

  private setPhase(phase: VoicePhase): void {
    this.phase = phase
    if (!this.stopped) this.state(phase)
  }

  private fail(message: string): void {
    if (this.stopped) return
    this.error(message)
    this.end()
  }

  private dispose(): void {
    this.stopped = true
    window.clearTimeout(this.retry)
    window.clearTimeout(this.handshake)
    this.socket?.close(1000)
    this.socket = undefined
    this.stopPlayback()
    this.stream?.getTracks().forEach((track) => { track.onended = null; track.stop() })
    this.microphone?.disconnect()
    this.capture?.disconnect()
    this.capture?.port.close()
    document.removeEventListener('visibilitychange', this.visibility)
    window.removeEventListener('pagehide', this.end)
    window.removeEventListener('online', this.reopen)
    navigator.mediaDevices.removeEventListener('devicechange', this.deviceChange)
    void this.context.close().catch(() => {})
    this.state(undefined)
    this.onEnd()
  }
}

export function voiceAvailable(): boolean {
  return window.isSecureContext && typeof AudioContext === 'function' && typeof AudioWorkletNode === 'function' &&
    typeof navigator.mediaDevices?.getUserMedia === 'function' && typeof WebSocket === 'function'
}
