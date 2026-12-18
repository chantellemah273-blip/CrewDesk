import { t } from './locale.js'
import { useEffect, useRef, useState } from 'react'
import type { VoicePhase } from '../../shared/voice'
import { BrowserVoiceCall, voiceAvailable, type VoiceTarget } from './voice-call'

export function useVoiceCall(target: VoiceTarget | undefined, onError: (message: string) => void) {
  const [phase, setPhase] = useState<VoicePhase>()
  const avatar = useRef<HTMLSpanElement>(null)
  const active = useRef<BrowserVoiceCall | undefined>(undefined)
  const fail = useRef(onError)
  fail.current = onError
  const conversationId = target?.conversationId
  const botId = target?.botId
  useEffect(() => {
    return () => active.current?.end()
  }, [conversationId, botId])
  const toggle = () => {
    if (active.current) { active.current.end(); return }
    if (!target || !voiceAvailable()) return
    try {
      const call = new BrowserVoiceCall(target, (next, energy) => {
        setPhase(next)
        avatar.current?.style.setProperty('--voice-energy', String(energy ?? 0))
      }, (message) => fail.current(message), () => { active.current = undefined })
      active.current = call
      void call.start()
    } catch { fail.current(t("Unable to start audio playback.", '无法启动音频播放。')) }
  }
  return { phase, avatar, toggle, supported: !!target && voiceAvailable(), stop: () => active.current?.end() }
}
