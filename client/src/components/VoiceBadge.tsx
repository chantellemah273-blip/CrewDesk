import { t } from '../locale.js'
import type { VoicePhase } from '../../../shared/voice'
import type { AvatarMood } from './Avatar'

export const VOICE_PHASE_LABELS: Record<VoicePhase, string> = {
  connecting: t("Connecting…", '连线中…'),
  listening: t("I'm listening", '我在听'),
  waiting: t("Thinking…", '思考中…'),
  speaking: t("Speaking", '正在说'),
}

export function voiceMoodForPhase(phase: VoicePhase): AvatarMood {
  if (phase === 'speaking') return 'speaking'
  if (phase === 'waiting') return 'thinking'
  return 'curious'
}

export function VoicePhoneBadge({ phase, size = 'md' }: { phase: VoicePhase; size?: 'sm' | 'md' }) {
  return (
    <span
      className={`voice-phone-badge${size === 'sm' ? ' is-sm' : ''}`}
      data-voice-phase={phase}
      aria-hidden="true"
    >
      <svg viewBox="0 0 24 24" fill="currentColor">
        <path d="M6.62 10.79a15.05 15.05 0 0 0 6.59 6.59l2.2-2.2a1 1 0 0 1 1.01-.24c1.12.37 2.33.57 3.58.57a1 1 0 0 1 1 1V20a1 1 0 0 1-1 1C10.61 21 3 13.39 3 4a1 1 0 0 1 1-1h3.5a1 1 0 0 1 1 1c0 1.25.2 2.46.57 3.58a1 1 0 0 1-.25 1.01l-2.2 2.2Z" />
      </svg>
    </span>
  )
}

export function VoiceWave() {
  return (
    <span className="voice-wave" aria-hidden="true">
      <i /><i /><i /><i /><i />
    </span>
  )
}
