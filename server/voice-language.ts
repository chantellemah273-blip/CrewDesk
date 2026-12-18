import { stripToolMarkup } from './tool-markup.js'

export const VOICE_SPOKEN_LIMIT = 42

export function voiceText(text: string): string {
  return stripToolMarkup(text)
    .replace(/<(?:think|thinking|reasoning)[^>]*>[\s\S]*?(?:<\/(?:think|thinking|reasoning)>|$)/gi, '')
    .replace(/```[\s\S]*?(?:```|$)/g, '')
    .replace(/!?\[([^\]]*)\]\([^\n)]*\)/g, '$1')
    .replace(/https?:\/\/[^\s）)]+|(?:[a-z]:[\\/]|\/)[^\s，。！？]+/gi, '')
    .replace(/(^|\n)\s*(?:#{1,6}|>|[-+*]\s|\d+\.\s)\s*/g, '$1')
    .replace(/[*_`~]/g, '').replace(/([。！？!?])\s*\n+/g, '$1').replace(/\n+/g, '。').trim().slice(0, 640)
}

export function voiceBrief(text: string, limit = VOICE_SPOKEN_LIMIT): string {
  const clean = voiceText(text)
  const sentences = clean.match(/[^。！？!?；;]+[。！？!?；;]*/gu) ?? []
  const filler = /^(?:好(?:的|嘞)?|收到|明白(?:了)?|我在|(?:以下是)?(?:结论|结果|总结|查询结果|核查结果|详细内容)|(?:已|已经)(?:查完|完成(?:核实|查询)?))[。！!：:]?$/u
  const sentence = (sentences.find((item) => !filler.test(item.trim())) ?? sentences[0] ?? '').trim()
  const chars = [...sentence]
  if (chars.length <= limit) return sentence
  const head = chars.slice(0, limit - 1).join('')
  const boundary = Math.max(head.lastIndexOf('，'), head.lastIndexOf('、'), head.lastIndexOf('：'))
  return head.slice(0, boundary >= 18 ? boundary : head.length).trimEnd() + '。'
}

function speechKey(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
}

export function voiceEcho(input: string, played: string): boolean {
  const heard = speechKey(input)
  const output = speechKey(played)
  // Require most of a substantial phrase to match recent audible output.
  if (heard.length < 8 || output.length < 8) return false
  const size = Math.max(7, Math.ceil(heard.length * .86))
  for (let i = 0; i + size <= heard.length; i++) {
    if (output.includes(heard.slice(i, i + size))) return true
  }
  return false
}

export function normalizeVoiceNames(text: string, agentNames: readonly string[]): string {
  const researcher = agentNames.find((name) => /^(?:信息搜集|信息收集)(?:\s*Bot)?$/iu.test(name))
  if (!researcher) return text
  const escapedName = /信息(?:搜集|收集|搜袭|采集)?\s*(?:[\[【(（]\s*)?(?:b\s*o\s*t|机器人)(?:\s*[\]】)）])?/giu
  return text.replace(escapedName, researcher).replace(/((?:让|找|叫|派给|交给|问问|请)(?:那个)?\s*)信息(?:搜集|收集)(?=\s*(?:去|来|帮|查|搜|核实|看|处理))/gu,
    (_, prefix: string) => prefix + researcher)
}

export function voiceProgressQuestion(text: string): boolean {
  return /^(?:结果|进度)[。？?！!\s]*$/u.test(text) ||
    /(?:找到哪(?:里|儿|一步)?了|查到哪(?:里|儿|一步)?了|查到没|没(?:有)?找到吗|查不到吗|有结果了吗|后台(?:干|做到|处理到)哪|进度(?:呢|怎样|怎么样|如何|到哪)|有(?:查到|出|拿到)?结果了吗|(?:查|做|弄|跑|核实)完(?:了)?(?:了?吗|没|没有|了[？?])|还在(?:查|处理|做|跑)(?:吗|么|呢)|(?:查到什么|查得怎么样|怎么样了|到哪一步了)[。？?！!\s]*$)/u.test(text)
}

export function voiceStopRequest(text: string): boolean {
  return /^\s*(?:请)?(?:先停(?:一下)?|停一下|停掉|停止|取消(?:刚才|前面|当前|这个|本次)?(?:的)?(?:任务|工作)?|别(?:查|找|搜|做)了|stop|cancel)[\p{P}\s]*$/iu.test(text)
}

export function voiceTaskClaim(text: string): boolean {
  return voiceWorkClaim(text) || /(?:还|尚)(?:没|未)(?:收到|拿到)(?:了)?[^。！？]{0,15}(?:结果|报告|答复)|(?:进度|结果|任务|派活)待确认/u.test(text)
}

export function voiceWorkClaim(text: string): boolean {
  return /(?:还|仍|正在)(?:在)?(?:查|核实|处理|搜集|整理)|(?:已|刚|只)(?:经)?(?:收到|拿到)(?:了)?[^。！？]{0,12}(?:回执|完整答复|派活结果)|(?:已|刚)(?:经)?(?:加派给|派给|让|安排|交给|查完|完成了这项)|我(?:这就|先)?(?:让|叫|安排)(?:后台|.{0,8}Bot)|(?:进度|结果|任务|派活)(?:还在|仍在|正在)/iu.test(text)
}

const topicSegmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' })

export function voiceTopicKey(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/反重力/g, 'antigravity').replace(/网友(?:实际)?测试/g, '网友实测')
}

export function voiceTopicWords(question: string, targetName?: string): string[] {
  const cleaned = voiceTopicKey(targetName ? question.replace(targetName, '') : question)
    .replace(/找到哪(?:里|儿|一步)?了|查到哪(?:里|儿|一步)?了|查到没|没(?:有)?找到吗|查不到吗|有结果了吗|后台(?:干|做到|处理到)哪|刚才|现在|前面|之前|上次|上一[个件项次份]|有没有|没有|是不是|不是|那[个项条件份轮][事的]?|这[个项条件份轮][事的]?|查完|做完|弄完|核实完|好了|已经|项目|任务|工作|完成|进度|怎么样|怎样|如何|还在|结果|查到|查得|回执|到哪一步|到哪|继续|多少|我要|帮我|看看|看一下|问一下|告诉我|说说|是否|他们|那边|这边|定时|提醒|日程|了吗|了没/g, '')
  const words = new Set([...topicSegmenter.segment(cleaned)].filter((item) => item.isWordLike && item.segment.length > 1).map((item) => item.segment))
  // ICU can split an unfamiliar Chinese project name into single characters. An empty
  // set would make a specific question match the latest unrelated task.
  if (!words.size) {
    for (const run of cleaned.match(/\p{Script=Han}{2,}/gu) ?? []) {
      const letters = Array.from(run)
      for (let i = 1; i < letters.length; i++) words.add(letters[i - 1]! + letters[i]!)
    }
  }
  return [...words]
}

export function voiceDispatchIntent(text: string): boolean {
  if (voiceProgressQuestion(text)) return false
  if (/(?:你自己查|你直接查|不要(?:交给|派给)|别(?:派|交给))/u.test(text)) return false
  return /(?:派给|派活|交给|转交|委托|安排.{0,18}(?:Bot|去|查|做|处理)|(?:让|叫|找|请).{0,30}(?:去查|再查|查查|查一下|查|搜搜|核实|处理|做|执行|生成|回复)|(?:帮我|替我|请你|再|继续)(?:再|去|先)?(?:查|搜|核实|调研|找一下)|^(?:帮忙)?(?:查|搜|核实|调查).{2,}|\b(?:ask|assign|delegate|look up|search for)\b)/iu.test(text)
}

export function namedVoiceTask(text: string, names: readonly string[]): { name: string; request: string } | undefined {
  if (!voiceDispatchIntent(text)) return undefined
  const match = /^\s*(?:(?:呃|嗯)[，,]?\s*)?(?:我想|能不能|麻烦你|你帮我|帮我|替我)?(?:请教|请叫|请让|请|让|叫|找|问问?|安排|派给|交给)(?:那个|咱们的)?\s*(.*)$/iu.exec(text)
  const tail = match?.[1]
  if (!tail) return undefined
  const name = [...names].sort((a, b) => b.length - a.length).find((item) => tail.toLowerCase().startsWith(item.toLowerCase()))
  if (!name) return undefined
  const request = tail.slice(name.length).replace(/^\s*(?:bot|机器人)?[，,：:\s]*/iu, '').trim()
  const work = /^(?:(?:再|去|来|帮我|先|给我|继续)\s*)*(?:查(?:一(?:下|查)|查|证|询)?|搜(?:一(?:下|搜)|搜|索)?|核实|核对|调研|做|处理|生成|回复)[，,：:\s]*(.*)$/u.exec(request)
  const subject = (work?.[1] ?? '').replace(/[\s\p{P}]/gu, '')
  if (subject.length < 2 || /^(?:个东西|一下|一遍|这件事|这个|这个事情|那件事|那个事情|结果|有结果告诉我)$/u.test(subject)) return undefined
  return { name, request }
}

export function voicePermitsTeamTool(text: string, tool: string): boolean {
  if (tool === 'MessageBot') return voiceDispatchIntent(text)
  if (tool === 'CreateGroupChat') return /(?:建|组|拉|创建|新建|组建).{0,18}(?:群聊|群组|群)/u.test(text)
  if (tool === 'CreateBot') return /(?:新建|创建|招募|添加).{0,18}(?:Bot|机器人)/iu.test(text)
  if (tool === 'ManageRoutine') return /定时|提醒|日程|排程|\b(?:reminders?|schedules?|routines?)\b/iu.test(text)
  return true
}

export function voiceActionTypes(text: string): string[] {
  return [
    ...(voiceDispatchIntent(text) ? ['派活'] : []),
    ...(voicePermitsTeamTool(text, 'CreateGroupChat') ? ['群聊'] : []),
    ...(voicePermitsTeamTool(text, 'CreateBot') ? ['新 Bot'] : []),
    ...(voicePermitsTeamTool(text, 'ManageRoutine') ? ['定时'] : []),
  ]
}

function voiceNumbers(text: string): string {
  const digits: Record<string, number> = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
  const values = text.replace(/\s+/gu, '').matchAll(/(\d+|[零〇一二两三四五六七八九十百]+)(年|月|日|号|点|分|秒|小时|天|次|周|万|元|%)/gu)
  return [...values].map(([, value, unit]) => {
    if (!value || !unit) return ''
    const material = [...value].map((char) => digits[char] ?? char).join('')
    const chinese = /^(?:(\d)?百)?(?:(\d)?十)?(\d)?$/u.exec(material)
    const normalized = chinese && /[百十]/u.test(material) ? Number(chinese[1] ?? (material.includes('百') ? 1 : 0)) * 100 +
      Number(chinese[2] ?? (material.includes('十') ? 1 : 0)) * 10 + Number(chinese[3] ?? 0) : Number(material)
    return String(normalized) + (unit === '号' ? '日' : unit)
  }).join(',')
}

export function voiceActionAgreement(a: string, b: string, names: readonly string[]): boolean {
  const left = normalizeVoiceNames(a, names)
  const right = normalizeVoiceNames(b, names)
  if (voiceActionTypes(left).join() !== voiceActionTypes(right).join()) return false
  if (names.some((name) => speechKey(left).includes(speechKey(name)) !== speechKey(right).includes(speechKey(name)))) return false
  if (voiceNumbers(left) !== voiceNumbers(right)) return false
  const x = [...speechKey(left)].slice(0, 320)
  const y = [...speechKey(right)].slice(0, 320)
  const previous = Array.from({ length: y.length + 1 }, (_, index) => index)
  for (const [i, character] of x.entries()) {
    let corner = previous[0]!
    previous[0] = i + 1
    for (const [j, other] of y.entries()) {
      const above = previous[j + 1]!
      previous[j + 1] = Math.min(above + 1, previous[j]! + 1, corner + Number(character !== other))
      corner = above
    }
  }
  return previous.at(-1)! <= Math.max(1, Math.floor(Math.max(x.length, y.length) * .2))
}

export function voiceGreeting(text: string): string | undefined {
  const cleaned = speechKey(text).replace(/^喂+(?=.{2})/u, '')
  if (/^(?:喂+|你好|您好|在吗|在不在|(?:你好)?(?:你)?(?:能)?听(?:得?到|得见)(?:我(?:说话)?)?吗|hello|hi|hey)$/iu.test(cleaned)) return '我在，听得到。'
  if (/^(?:好(?:的)?|收到|嗯+|谢谢(?:你|啦)?)$/u.test(cleaned)) return '好。'
}
