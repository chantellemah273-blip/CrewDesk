import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { recognizeDeepSeek, type VoiceRecognition } from './voice-providers.js'
import { voiceActionAgreement, voiceActionTypes } from './voice-language.js'

interface SenseVoiceStream {
  acceptWaveform: (audio: { sampleRate: number; samples: Float32Array }) => void
}

interface SenseVoiceRecognizer {
  createStream: () => SenseVoiceStream
  decodeAsync: (stream: SenseVoiceStream) => Promise<{ text: string }>
}

interface SenseVoicePackage {
  OfflineRecognizer: { createAsync: (config: object) => Promise<SenseVoiceRecognizer> }
}

export function loadVoiceLocalAsr(directory: string): LocalVoiceAsr | undefined {
  const model = path.join(directory, 'model.int8.onnx')
  const tokens = path.join(directory, 'tokens.txt')
  if (!existsSync(model) || !existsSync(tokens)) return undefined
  try {
    const require = createRequire(import.meta.url)
    const addon = require('sherpa-onnx-node') as SenseVoicePackage
    return new LocalVoiceAsr(addon.OfflineRecognizer.createAsync({
      featConfig: { sampleRate: 16000, featureDim: 80 },
      modelConfig: { tokens, provider: 'cpu', numThreads: 3, senseVoice: {
        model, language: process.env.VOICE_ASR_LANGUAGE?.trim() || 'zh', useInverseTextNormalization: 1,
      } },
    }))
  } catch (error) {
    console.warn('[Voice ASR] 本机识别组件不可用，使用现有识别服务。', error instanceof Error ? error.name : '')
    return undefined
  }
}

export class LocalVoiceAsr {
  private pending = Promise.resolve()
  private readonly engine: Promise<SenseVoiceRecognizer | undefined>

  constructor(engine: Promise<SenseVoiceRecognizer>) {
    this.engine = engine.catch(() => {
      console.warn('[Voice ASR] 本机模型加载失败，使用 DeepSeek ASR。')
      return undefined
    })
  }

  utterance(key: string, signal: AbortSignal, names: readonly string[]): VoiceRecognition {
    const chunks: Buffer[] = []
    return {
      push: (pcm) => { chunks.push(pcm) },
      finish: async () => {
        const pcm = Buffer.concat(chunks)
        chunks.length = 0
        const fallback = () => {
          signal.throwIfAborted()
          const remote = recognizeDeepSeek(key, signal)
          remote.push(pcm)
          return remote.finish()
        }
        let text: string
        try { text = await this.decode(pcm, signal) }
        catch { return fallback() }
        if (!text) return { text, billedSeconds: 0 }
        if (!voiceActionTypes(text).length) return { text, billedSeconds: 0 }
        try {
          const check = await fallback()
          return { text, billedSeconds: check.billedSeconds,
            ...(voiceActionAgreement(text, check.text, names) ? {} : { needsRepeat: true, alternative: check.text }) }
        } catch {
          signal.throwIfAborted()
          return { text, billedSeconds: 0, needsRepeat: true }
        }
      },
    }
  }

  private decode(pcm: Buffer, signal: AbortSignal): Promise<string> {
    const job = this.pending.then(async () => {
      signal.throwIfAborted()
      const engine = await this.engine
      if (!engine) throw new Error('Local ASR unavailable')
      signal.throwIfAborted()
      const stream = engine.createStream()
      const samples = new Float32Array(pcm.length / 2)
      for (let i = 0; i < samples.length; i++) samples[i] = pcm.readInt16LE(i * 2) / 32768
      stream.acceptWaveform({ samples, sampleRate: 16000 })
      const result = await engine.decodeAsync(stream)
      signal.throwIfAborted()
      return result.text.replace(/<\|[^|]+\|>/g, '').trim()
    })
    this.pending = job.then(() => undefined, () => undefined)
    return job
  }
}
