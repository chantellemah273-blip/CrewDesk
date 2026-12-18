export const BUBBLE_OPEN = '<bot-bubble>'
export const BUBBLE_CLOSE = '</bot-bubble>'

export const bubbleInstructions = `需在侧栏喊用户时末尾可附 ${BUBBLE_OPEN}4字内${BUBBLE_CLOSE}（如「图片好了」）。`

/** Sanitizes and clamps a sidebar cloud bubble string to at most 4 visible characters. */
export function sanitizeBubbleText(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const compact = raw.replace(/\s+/gu, ' ').trim()
  const stripped = compact.replace(/^[\s.,!?;:~`'""''「」【】()（）…。，！？、·—-]+|[\s.,!?;:~`'""''「」【】()（）…。，！？、·—-]+$/gu, '').trim()
  if (!stripped) return ''
  return Array.from(stripped).slice(0, 4).join('')
}

/** Strips `<bot-bubble>...</bot-bubble>` markers from a Bot reply and extracts the last valid 4-char bubble. */
export function splitBubbleReply(reply: string): { text: string; bubble?: string } {
  let bubble: string | undefined
  const pattern = /<bot-bubble>([\s\S]*?)<\/bot-bubble>/giu
  let clean = reply.replace(pattern, (_match, inner: string) => {
    const parsed = sanitizeBubbleText(inner)
    if (parsed) bubble = parsed
    return ''
  })
  // Strip dangling unclosed tag at tail if truncated
  const dangling = clean.search(/<bot-bubble(?:\s|>|$)/iu)
  if (dangling >= 0) clean = clean.slice(0, dangling)
  return {
    text: clean.trimEnd(),
    ...(bubble ? { bubble } : {}),
  }
}
