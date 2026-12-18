import { nextRun } from './cron.js'

export class RoutineValidationError extends Error {}

export function localRoutineDate(date: Date): string {
  const two = (value: number) => String(value).padStart(2, '0')
  return `${String(date.getFullYear()).padStart(4, '0')}-${two(date.getMonth() + 1)}-${two(date.getDate())}T${two(date.getHours())}:${two(date.getMinutes())}`
}

export function routineText(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !value.trim()) throw new RoutineValidationError(`${field} 必须为非空字符串`)
  return value.trim()
}

export function routineEnabled(value: unknown): boolean | undefined {
  if (value === undefined || typeof value === 'boolean') return value
  throw new RoutineValidationError('enabled 必须为布尔值')
}

export function validateRoutineRunAt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(new Date(value).getTime()) || value <= Date.now()) {
    throw new RoutineValidationError('runAt 必须为未来的有效毫秒时间戳')
  }
  return value
}

export function nextRoutineCron(cron: string): number {
  const fields = cron.split(/ +/)
  const field = /^(?:\*|\d+(?:-\d+)?)(?:\/\d+)?(?:,(?:\*|\d+(?:-\d+)?)(?:\/\d+)?)*$/
  if (!/^[\d *,/-]+$/.test(cron) || fields.length !== 5 || !fields.every((part) => field.test(part))) {
    throw new RoutineValidationError('cron 必须为 5 段数字或通配符格式，例如 0 12 * * *')
  }
  if (fields[2] !== '*' && fields[4] !== '*') throw new RoutineValidationError('cron 不能同时限制日期和星期')
  let next: Date | null
  try { next = nextRun(cron) }
  catch { throw new RoutineValidationError('cron 的时间字段超出允许范围或步长无效') }
  if (!next) throw new RoutineValidationError('cron 在未来两年内没有可执行的时间')
  return next.getTime()
}

export function parseRoutineSchedule(input: Record<string, unknown>, now = Date.now()): { cron?: string; runAt?: number | null } {
  const { cron, runAt, localRunAt, delayMinutes } = input
  if (cron !== undefined && typeof cron !== 'string') throw new RoutineValidationError('cron 必须为字符串')
  const expression = cron?.trim()
  const choices = [!!expression, runAt !== undefined && runAt !== null, localRunAt !== undefined, delayMinutes !== undefined]
  if (choices.filter(Boolean).length > 1) throw new RoutineValidationError('cron、runAt、localRunAt 和 delayMinutes 只能指定一种执行时间')
  if (localRunAt !== undefined) {
    const local = routineText(localRunAt, 'localRunAt')
    if (!local || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(local)) {
      throw new RoutineValidationError('localRunAt 必须使用 YYYY-MM-DDTHH:mm 格式')
    }
    const date = new Date(local)
    if (localRoutineDate(date) !== local) throw new RoutineValidationError('localRunAt 不是有效的本地日期和时间')
    return { runAt: validateRoutineRunAt(date.getTime()) }
  }
  if (delayMinutes !== undefined) {
    if (typeof delayMinutes !== 'number' || !Number.isInteger(delayMinutes) || delayMinutes <= 0) {
      throw new RoutineValidationError('delayMinutes 必须为正整数')
    }
    return { runAt: validateRoutineRunAt(now + delayMinutes * 60_000) }
  }
  return {
    ...(expression !== undefined ? { cron: expression } : {}),
    ...(runAt !== undefined ? { runAt: runAt === null ? null : validateRoutineRunAt(runAt) } : {}),
  }
}
