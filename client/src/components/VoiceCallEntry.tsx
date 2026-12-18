import type { Message } from '../../../shared/types'
import { Icon } from './Icon'

export function VoiceCallEntry({ message, onOpen }: { message: Message; onOpen: (message: Message) => void }) {
  return <button type="button" id={'m-' + message.id} className="bot-relay voice-entry" onClick={() => onOpen(message)}>
    <Icon name="mic" size={16} />{message.text}
  </button>
}
