import type { Message } from '../shared/types.js'

export const CHOICES_OPEN = '<bot-choices>'
const CHOICES_CLOSE = '</bot-choices>'

export const choiceInstructions = `要用户2~4选1时末尾附 ${CHOICES_OPEN}{"question":"问","options":["甲","乙"]}${CHOICES_CLOSE}，正文勿复列。`

export function splitChoiceReply(reply: string): Pick<Message, 'text' | 'choiceCard'> {
  const start = reply.indexOf(CHOICES_OPEN)
  if (start < 0) return { text: reply.trimEnd() }
  const text = reply.slice(0, start).trimEnd()
  const end = reply.indexOf(CHOICES_CLOSE, start + CHOICES_OPEN.length)
  if (end < 0) return { text }

  try {
    const value = JSON.parse(reply.slice(start + CHOICES_OPEN.length, end)) as { question?: unknown; options?: unknown } | null
    if (!value || typeof value.question !== 'string' || !Array.isArray(value.options) || value.options.length < 2 || value.options.length > 4) return { text }
    const question = value.question.trim()
    const options = value.options.map((option) => typeof option === 'string' ? option.trim() : '')
    if (!question || question.length > 180 || options.some((option) => !option || option.length > 120 || /[\r\n]/.test(option)) || new Set(options).size !== options.length) return { text }
    return { text, choiceCard: { question, options } }
  } catch {
    return { text }
  }
}
