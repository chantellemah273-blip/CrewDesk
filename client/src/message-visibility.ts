import type { Message } from '../../shared/types.js'

export function isVisibleChatMessage(message: Pick<Message, 'authorId'>): boolean {
  return message.authorId !== 'routine'
}
