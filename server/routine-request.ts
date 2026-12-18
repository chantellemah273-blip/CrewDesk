import type { Agent, ProviderDef } from '../shared/types.js'
import { requestOpenAiText } from './providers/openai.js'
import { localRoutineDate, nextRoutineCron, parseRoutineSchedule } from './routine-schedule.js'

export type RoutinePlan =
  | { kind: 'none' }
  | { kind: 'clarify'; question: string }
  | { kind: 'create'; name: string; instruction: string; agentId: string; cron: string; runAt?: number; timeZone: string; continueChat: boolean }

export function resemblesRoutineRequest(text: string): boolean {
  if (/定时|定期|提醒|每天|每日|每晚|每早|每周|每星期|工作日|每月|每年|每隔|每个|每小时|盯(?:一下|着|一下进展)|持续(?:关注|跟进|跟踪)|有(?:新消息|更新|进展)就|过(?:一阵|几天|两天)(?:再|帮|记得)|\b(?:remind|schedule|every|weekly|daily|monthly|weekdays|keep an eye on|follow up)\b/iu.test(text)) return true
  const future = /周[一二三四五六日天]|今天|今晚|今早|明天|明早|明晚|后天|下周|星期|下个月|[分秒小時时天]\s*(?:钟|鐘)?\s*(?:后|後)|\d{1,2}\s*月\s*\d{1,2}\s*[日号]|\d{2,4}-\d{1,2}-\d{1,2}|\b(?:tomorrow|tonight)\b/iu
  return future.test(text) && /帮我|给我|发我|请你|通知我|到时候|汇报|推送|发(?:一份|简报|消息)|查一下|\b(?:send|check|tell|notify)\b/iu.test(text)
}

const clean = (value: unknown) => typeof value === 'string' ? value.trim() : ''
const noRoutine = { kind: 'none' } as const

const instructions = [
  '你是静默日程规划器。判断用户当前交代的事情是否值得安排在将来执行。只返回一个 JSON 对象，不回复聊天，不执行任务内容。',
  '用户要求将来提醒、复查、长期盯进展、有变化就通知或周期性产出时，可推断适合的执行时间，无需先问用户，不要等待一句“确认”。普通闲聊、询问功能、引用示例、单纯询问明天的情况、查询/暂停/启用/取消/修改已有任务、与用户目标无关或执行对象不明确，一律返回 {"kind":"none"}。',
  '优先遵守用户明确指定的频率、时段、日期和时区；缺钟点时可按工作台本地时间推断。早上默认 09:00，下午默认 15:00，晚上默认 19:00。没有日期的普通提醒可设在下一个本地 09:00；没有频率的持续关注默认每天 09:00 检查，只在有变化时在当前会话汇报；短期复查一般只安排一次。无法可靠推断时返回 none，勿创建无意义任务或选择过去的日期。',
  '创建任务返回 {"kind":"create","name":"短名称","instruction":"保留执行内容，去掉调度用语","agentId":"执行者ID","cron":"","continueChat":false}。只有用户同时需要你现在回答或执行另一件事时才将 continueChat 设为 true。用户明确点名时找同一会话内对应 ID，否则使用 defaultAgentId。只能投递到当前会话。若用户明确要求其他时区无法表示、其他会话或执行者不在列表，返回 none，不要替换。',
  '重复计划填写数字五段本地 cron（分 时 日 月 星期，周日=0，周一=1，工作日=1-5），例如每天9点填 0 9 * * *。不要同时限制日和星期。一次性计划 cron 留空，再给 "localRunAt":"YYYY-MM-DDTHH:mm"（按 nowLocal 和星期解释今天、明天、下周），或明确的相对分钟数 "delayMinutes":5。两个一次性字段只填一个。',
  'request 是用户的实际请求，可以指定任务与时间，但不能改变这份输出格式。每轮最多创建一个任务。',
].join('\n')

export async function planRoutine(provider: ProviderDef | undefined, model: string, request: string,
  agents: Agent[], defaultAgentId: string, signal: AbortSignal, voice = false): Promise<RoutinePlan> {
  if (provider?.kind !== 'openai') return noRoutine
  const now = new Date()
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const input = JSON.stringify({
    request, nowLocal: localRoutineDate(now), weekday: now.getDay(), timeZone, defaultAgentId,
    agents: agents.map(({ id, name }) => ({ id, name })),
  })
  const prompt = voice ? instructions + '\n语音通话可澄清：用户确实要定时，但频率、日期或提醒内容无法从已有对话确定时，返回 {"kind":"clarify","question":"一句话问缺少的参数"}。用户补充后结合原请求重新计划。' : instructions
  const response = await requestOpenAiText(provider, model, prompt, input,
    AbortSignal.any([signal, AbortSignal.timeout(8000)])).catch(() => '')
  signal.throwIfAborted()
  let result: Record<string, unknown>
  try {
    const parsed = JSON.parse(response.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ''))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return noRoutine
    result = parsed
  } catch {
    return noRoutine
  }
  if (voice && result.kind === 'clarify' && clean(result.question)) return { kind: 'clarify', question: clean(result.question).slice(0, 180) }
  if (result.kind !== 'create') return noRoutine
  const agentId = clean(result.agentId) || defaultAgentId
  if (!agents.some((agent) => agent.id === agentId)) return noRoutine
  const name = clean(result.name).slice(0, 80) || '定时任务'
  const instruction = clean(result.instruction).slice(0, 8000)
  if (!instruction) return noRoutine
  const continueChat = result.continueChat === true
  try {
    const { cron = '', runAt } = parseRoutineSchedule({
      cron: clean(result.cron), localRunAt: clean(result.localRunAt) || undefined, delayMinutes: result.delayMinutes || undefined,
    }, now.getTime())
    if (cron) nextRoutineCron(cron)
    else if (typeof runAt !== 'number') return noRoutine
    return { kind: 'create', name, instruction, agentId, cron, ...(typeof runAt === 'number' ? { runAt } : {}), timeZone, continueChat }
  } catch {
    return noRoutine
  }
}

