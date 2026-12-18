import { randomUUID } from 'node:crypto'
import { WebSocket } from 'ws'
import { voiceSend } from './voice-socket.js'
import type { VoiceTone } from '../shared/voice.js'

export interface VoiceRecognition {
  push(pcm: Buffer): void
  finish(): Promise<{ text: string; billedSeconds: number; needsRepeat?: boolean; alternative?: string }>
}

export function recognizeFunAsr(key: string, signal: AbortSignal): VoiceRecognition {
  const ws = new WebSocket('wss://dashscope.aliyuncs.com/api-ws/v1/inference', {
    headers: { authorization: 'Bearer ' + key }, handshakeTimeout: 6000, maxPayload: 128 * 1024,
  })
  const taskId = randomUUID()
  const sentences = new Map<number, string>()
  const queued: Buffer[] = []
  let pendingBytes = 0
  let billedSeconds = 0
  let ready = false
  let ending = false
  const sendControl = (action: string, payload: object) => voiceSend(ws,
    JSON.stringify({ header: { action, task_id: taskId, streaming: 'duplex' }, payload }))
  const result = new Promise<{ text: string; billedSeconds: number }>((resolve, reject) => {
    const fail = (message: string) => { reject(new Error(message)); ws.terminate() }
    const timeout = setTimeout(() => fail('百炼语音识别超时'), 80_000).unref()
    const abort = () => fail('语音识别已停止')
    signal.addEventListener('abort', abort, { once: true })
    ws.once('close', () => {
      clearTimeout(timeout)
      signal.removeEventListener('abort', abort)
      reject(new Error('百炼语音识别连接已关闭'))
    })
    ws.once('error', () => fail('无法连接百炼语音识别'))
    ws.on('open', () => sendControl('run-task', {
      task_group: 'audio', task: 'asr', function: 'recognition', model: 'fun-asr-realtime',
      parameters: { format: 'pcm', sample_rate: 16000, max_sentence_silence: 450 },
      input: {},
    }))
    ws.on('message', (data, binary) => {
      if (binary) return
      try {
        const event = JSON.parse(data.toString())
        if (event.header?.task_id !== taskId) return
        switch (event.header.event) {
          case 'task-started':
            ready = true
            for (const pcm of queued.splice(0)) voiceSend(ws, pcm)
            pendingBytes = 0
            if (ending) sendControl('finish-task', { input: {} })
            break
          case 'result-generated': {
            const { sentence, usage } = event.payload?.output ?? {}
            if (sentence?.sentence_end && !sentence.heartbeat && Number.isInteger(sentence.sentence_id) && typeof sentence.text === 'string') {
              sentences.set(sentence.sentence_id, sentence.text)
              if (Number.isFinite(usage?.duration)) billedSeconds = Math.max(billedSeconds, usage.duration)
            }
            break
          }
          case 'task-finished':
            resolve({ text: [...sentences.entries()].sort(([a], [b]) => a - b).map(([, value]) => value).join(''), billedSeconds })
            ws.close(1000)
            break
          case 'task-failed': fail('百炼语音识别拒绝了当前音频')
        }
      } catch { fail('百炼语音识别返回无效事件') }
    })
  })
  // The recognition connection can fail before the user has finished speaking.
  void result.catch(() => {})
  return {
    push(pcm) {
      if (ready) voiceSend(ws, pcm)
      else if (!ending && ws.readyState < WebSocket.CLOSING) {
        pendingBytes += pcm.length
        if (pendingBytes > 256_000) ws.terminate()
        else queued.push(pcm)
      }
    },
    finish() {
      if (!ending && ready) sendControl('finish-task', { input: {} })
      ending = true
      const deadline = setTimeout(() => ws.terminate(), 7000).unref()
      return result.finally(() => clearTimeout(deadline))
    },
  }
}

export function pcmWave(pcm: Buffer, sampleRate = 16000): Uint8Array<ArrayBuffer> {
  const wav = Buffer.alloc(44)
  wav.write('RIFF', 0)
  wav.writeUInt32LE(36 + pcm.length, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(sampleRate, 24)
  wav.writeUInt32LE(sampleRate * 2, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(pcm.length, 40)
  return new Uint8Array(Buffer.concat([wav, pcm]))
}

export function recognizeDeepSeek(key: string, signal: AbortSignal): VoiceRecognition {
  const chunks: Buffer[] = []
  return {
    push(pcm) { chunks.push(pcm) },
    async finish() {
      const pcm = Buffer.concat(chunks)
      chunks.length = 0
      const form = new FormData()
      form.append('file', new Blob([pcmWave(pcm)], { type: 'audio/wav' }), 'voice.wav')
      const response = await fetch('https://api.deepseek.com/v1/tools/asr', {
        method: 'POST', headers: { authorization: 'Bearer ' + key }, body: form,
        signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
      })
      if (!response.ok) throw new Error(`DeepSeek 语音识别暂不可用（HTTP ${response.status}）`)
      const { text, duration_ms } = await response.json() as { text?: unknown; duration_ms?: unknown }
      return { text: typeof text === 'string' ? text : '',
        billedSeconds: Math.ceil(typeof duration_ms === 'number' ? duration_ms / 1000 : pcm.length / 32000) }
    },
  }
}

function connectDeepSeekSpeech(key: string, voice: VoiceTone): WebSocket {
  return new WebSocket(`wss://api.deepseek.com/v1/tools/tts?voice_id=${voice}&format=pcm`, {
    headers: { authorization: 'Bearer ' + key }, handshakeTimeout: 8000, maxPayload: 512 * 1024,
  })
}

export function prepareDeepSeekSpeech(key: string, voice: VoiceTone) {
  const ws = connectDeepSeekSpeech(key, voice)
  let available = true
  ws.on('error', () => { /* The consuming turn can open a fresh connection if preconnection fails. */ })
  const discard = () => {
    if (!available) return
    available = false
    clearTimeout(timer)
    ws.terminate()
  }
  const timer = setTimeout(discard, 12000).unref()
  return {
    take() {
      if (!available) return undefined
      available = false
      clearTimeout(timer)
      return ws.readyState < WebSocket.CLOSING ? ws : undefined
    },
    discard,
  }
}

export function speakDeepSeek(key: string, voice: VoiceTone, text: string, signal: AbortSignal,
  onPcm: (pcm: Buffer) => void, prepared?: ReturnType<typeof prepareDeepSeekSpeech>): Promise<void> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const ws = prepared?.take() ?? connectDeepSeekSpeech(key, voice)
    const abort = () => { reject(signal.reason); ws.terminate() }
    const timeout = setTimeout(() => { reject(new Error('DeepSeek 语音合成超时')); ws.terminate() }, 25000).unref()
    signal.addEventListener('abort', abort, { once: true })
    ws.once('close', () => {
      clearTimeout(timeout)
      signal.removeEventListener('abort', abort)
      reject(new Error('DeepSeek 语音合成连接已关闭'))
    })
    ws.once('error', () => { reject(new Error('无法连接 DeepSeek 语音合成')); ws.terminate() })
    const submit = () => {
      voiceSend(ws, JSON.stringify({ event: 'text', text }))
      voiceSend(ws, '{"event":"finish_text"}')
    }
    ws.on('message', (data, binary) => {
      if (signal.aborted) return
      if (binary && Buffer.isBuffer(data)) { onPcm(data); return }
      try {
        const finish = JSON.parse(data.toString())
        if (finish.event !== 'finish') return
        if (finish.code === 'success') resolve()
        else reject(new Error('DeepSeek 未能合成这段答复'))
        ws.close(1000)
      } catch { reject(new Error('DeepSeek 语音合成返回无效事件')); ws.terminate() }
    })
    if (ws.readyState === WebSocket.OPEN) submit()
    else ws.once('open', submit)
  })
}
