import type { Message } from './types.js'

type RenderMessage = Pick<Message, 'text' | 'media' | 'renderTasks' | 'warnings'>

export function displayRenderTasks(message: Pick<Message, 'renderTasks'>) {
  return (message.renderTasks ?? []).filter((task) => task.kind !== 'image' || task.stage !== 'failed')
}

const assetPath = '(?:https?://[^/\\s<>()]+)?/(?:api/minimax/)?assets/[a-z\\d_-]{6,}(?:/file)?'
const inlineAsset = new RegExp('!?\\[[^\\]\\n]*\\]\\(' + assetPath + '\\)|<?' + assetPath + '>?', 'giu')
const storageError = /^(?:⚠️\s*)?(?:EPERM|EACCES|EBUSY):[^\n]*\brename\b[^\n]*\.json/iu
const technicalLine = /^\s*(?:[-*]\s*)?(?:\*\*)?(?:model[_ -]?id|模型(?:\s*ID)?|LoRA|seed|种子|aspect[_ -]?ratio|画幅|比例|steps|步数|采样步数)\s*(?:\*\*)?\s*[:：]/iu
const inlineRatio = /([，,、；;（(]\s*)?(?:(?:画幅|比例)\s*[:：]?\s*)?\b\d{1,3}\s*[:：]\s*\d{1,3}\b\s*(?:[，,、；;）)]\s*)?/gu
const legacyRenderBubbles = new Set([
  '暂时无法确认工作台是否收到任务，请先看工作台队列。', '工作台没能接下这次制作。',
  '这次暂时没拿到成品。', '图出来了。', '视频做好了。', '已停止等待制作结果。',
])

function delivered(message: RenderMessage): boolean {
  return !!(message.media?.length || message.renderTasks?.some((task) => task.stage === 'completed' && task.media))
}

/** The media card already owns its asset link. Keep old saved receipts out of the chat and future context. */
export function renderReplyText(message: RenderMessage, includeParameters = true, queued = false): string {
  if (message.renderTasks?.length && legacyRenderBubbles.has(message.text.trim())) return ''
  if (!queued && !delivered(message)) return message.text
  const text = message.text.replace(inlineAsset, '')
  const stripParameters = !includeParameters || text !== message.text
  return text.split('\n').filter((line) => !storageError.test(line.trim()) && !(stripParameters && technicalLine.test(line)))
    .map((line) => {
      if (!stripParameters || !/出图|图出来了|已生成|已完成|成品|生成好了/u.test(line)) return line
      return line.replace(inlineRatio, (ratio, leading: string | undefined, index: number) =>
        leading && !/[（(]/u.test(leading) && index + ratio.length < line.length ? leading.trim() : '')
    }).join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

export function renderReplyWarnings(message: RenderMessage): string[] {
  const warnings = message.warnings ?? []
  return delivered(message) ? warnings.filter((warning) => !storageError.test(warning.trim())) : warnings
}
