import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { nextRun } from './cron.js'
import { emit } from './events.js'
import { JsonWrites, replaceJson } from './json-writes.js'
import { nextRoutineCron, RoutineValidationError, validateRoutineRunAt } from './routine-schedule.js'
import type { Routine, RoutineRun } from '../shared/types.js'

export type RoutineRunner = (routine: Routine) => Promise<{ messageId?: string }>
export type NewBotRoutine = Pick<Routine, 'id' | 'name' | 'agentId' | 'conversationId' | 'cron' | 'runAt' | 'instruction' | 'timeZone'> & {
  createdByBotId: string
  enabled?: boolean
}
export type RoutinePatch = Partial<Pick<Routine, 'name' | 'instruction' | 'cron' | 'timeZone' | 'agentId' | 'enabled'>> & {
  runAt?: number | null
}

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim()
}

function timestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(new Date(value).getTime())
}

function storedRun(value: unknown): value is RoutineRun {
  if (!value || typeof value !== 'object') return false
  const run = value as Record<string, unknown>
  return timestamp(run.at) && typeof run.durationMs === 'number' && Number.isFinite(run.durationMs) &&
    (run.status === 'ok' || run.status === 'error' || run.status === 'skipped')
}

function loadRoutine(value: unknown): Routine | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const { id, name, agentId, conversationId, instruction, cron, runAt, timeZone, createdByBotId,
    enabled, createdAt, lastRunAt, runs } = value as Record<string, unknown>
  if (!nonempty(id) || !nonempty(name) || !nonempty(agentId) || !nonempty(conversationId) || !nonempty(instruction)) return undefined
  return {
    id, name, agentId, conversationId, instruction,
    cron: typeof cron === 'string' ? cron : '',
    enabled: typeof enabled === 'boolean' ? enabled : true,
    createdAt: timestamp(createdAt) ? createdAt : Date.now(),
    runs: Array.isArray(runs) ? runs.filter(storedRun) : [],
    ...(timestamp(runAt) ? { runAt } : {}),
    ...(timestamp(lastRunAt) ? { lastRunAt } : {}),
    ...(nonempty(timeZone) ? { timeZone } : {}),
    ...(nonempty(createdByBotId) ? { createdByBotId } : {}),
  }
}

/** Scheduled and webhook-triggered jobs. Persisted in data/routines.json; checked every 20s. */
export class Routines {
  private readonly file: string
  private routines: Routine[] = []
  private timer: NodeJS.Timeout | null = null
  private readonly running = new Set<string>()
  private readonly writes = new JsonWrites(0, (file, durable) => replaceJson(file, JSON.stringify(this.routines, null, 2), durable), 'routines')

  constructor(
    dataDir: string,
    private readonly run: RoutineRunner,
  ) {
    mkdirSync(dataDir, { recursive: true })
    this.file = path.join(dataDir, 'routines.json')
    if (existsSync(this.file)) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(this.file, 'utf8').replace(/^\uFEFF/, ''))
        this.routines = (Array.isArray(parsed) ? parsed : [parsed]).map(loadRoutine).filter((routine) => routine !== undefined)
      } catch {
        this.routines = []
      }
    }
    for (const routine of this.routines) this.reschedule(routine)
    this.flush()
  }

  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => void this.tick(), 20_000)
  }

  list(): Routine[] {
    return this.routines
  }

  get(id: string): Routine | undefined {
    return this.routines.find((r) => r.id === id)
  }

  createFromBot(input: NewBotRoutine): Routine {
    const existing = this.get(input.id)
    if (existing) return existing
    if (input.cron && input.runAt !== undefined) throw new RoutineValidationError('cron 和 runAt 不能同时设置')
    const nextCronAt = input.cron ? nextRoutineCron(input.cron) : undefined
    if (input.runAt !== undefined) validateRoutineRunAt(input.runAt)
    const routine: Routine = { ...input, enabled: true, createdAt: Date.now(), runs: [] }
    this.reschedule(routine, nextCronAt)
    if (routine.nextRunAt === undefined) throw new RoutineValidationError('任务缺少有效的执行时间')
    if (input.enabled === false) {
      routine.enabled = false
      delete routine.nextRunAt
    }
    this.replace([...this.routines, routine])
    return routine
  }

  update(id: string, patch: RoutinePatch): Routine | undefined {
    const current = this.get(id)
    if (!current) return undefined
    const cron = patch.cron?.trim()
    const runAt = patch.runAt
    if (cron && typeof runAt === 'number') throw new RoutineValidationError('cron 和 runAt 不能同时设置')
    const nextCronAt = cron ? nextRoutineCron(cron) : undefined
    const updated: Routine = {
      ...current,
      name: patch.name ?? current.name,
      instruction: patch.instruction ?? current.instruction,
      agentId: patch.agentId ?? current.agentId,
      enabled: patch.enabled ?? (nextCronAt !== undefined || typeof runAt === 'number' || current.enabled),
    }
    if (patch.timeZone !== undefined) updated.timeZone = patch.timeZone
    if (cron !== undefined) updated.cron = cron
    if (cron || runAt === null) delete updated.runAt
    if (typeof runAt === 'number') {
      updated.runAt = validateRoutineRunAt(runAt)
      updated.cron = ''
      delete updated.lastRunAt
    }
    this.reschedule(updated, nextCronAt)
    if (updated.enabled && updated.nextRunAt === undefined) throw new RoutineValidationError('任务缺少有效的下次执行时间')
    this.replace(this.routines.map((routine) => routine === current ? updated : routine))
    return updated
  }

  delete(id: string): boolean {
    return this.deleteAll(new Set([id]))
  }

  deleteAll(ids: ReadonlySet<string>): boolean {
    const next = this.routines.filter((r) => !ids.has(r.id))
    if (next.length === this.routines.length) return false
    this.replace(next)
    return true
  }

  /** Keep existing webhook-triggered routines available. */
  async trigger(id: string, extra?: string): Promise<RoutineRun | undefined> {
    const r = this.get(id)
    if (!r || r.createdByBotId) return undefined
    return this.execute(r, extra)
  }

  private reschedule(r: Routine, nextCronAt?: number): void {
    delete r.nextRunAt
    if (r.enabled && r.runAt !== undefined && r.lastRunAt === undefined) {
      r.nextRunAt = r.runAt
    } else if (r.enabled && r.cron) {
      try {
        const next = nextCronAt ?? nextRun(r.cron)?.getTime()
        if (next !== undefined) r.nextRunAt = next
      } catch {
        // An older invalid cron can be repaired through update().
      }
    }
  }

  private tick(): void {
    const now = Date.now()
    for (const r of this.routines) {
      if (!r.enabled || !r.nextRunAt || r.nextRunAt > now || this.running.has(r.id)) continue
      void this.execute(r).catch((err) => console.error('[routine] 无法保存执行记录', err))
    }
  }

  private async execute(r: Routine, extra?: string): Promise<RoutineRun> {
    if (this.running.has(r.id)) {
      const skipped: RoutineRun = { at: Date.now(), status: 'skipped', durationMs: 0, error: 'already running' }
      return skipped
    }
    this.running.add(r.id)
    const started = Date.now()
    try {
      if (r.runAt !== undefined) {
        // Record the attempt before handing it off so restarting cannot execute it again.
        const attempted = { ...r, enabled: false, lastRunAt: started }
        this.reschedule(attempted)
        this.replace(this.routines.map((routine) => routine === r ? attempted : routine))
        r = attempted
      }
      let run: RoutineRun
      try {
        const result = await this.run(extra ? { ...r, instruction: `${r.instruction}\n\n${extra}` } : r)
        run = { at: started, status: 'ok', durationMs: Date.now() - started, ...(result.messageId ? { messageId: result.messageId } : {}) }
      } catch (err) {
        run = { at: started, status: 'error', durationMs: Date.now() - started, error: err instanceof Error ? err.message : String(err) }
      }
      const current = this.get(r.id)
      // An edit preserves the run history, while a deleted and recreated task gets a fresh history.
      if (current?.runs === r.runs) {
        const completed = { ...current, runs: [run, ...current.runs].slice(0, 20) }
        if (current.runAt === undefined || current.runAt === r.runAt) completed.lastRunAt = started
        if (current === r) this.reschedule(completed)
        // Keep the clock advanced in memory even if saving the completed attempt fails.
        this.routines = this.routines.map((routine) => routine === current ? completed : routine)
        this.flush()
      }
      return run
    } finally {
      this.running.delete(r.id)
    }
  }

  private flush(): void {
    this.writes.flush(this.file)
    emit({ type: 'routines', routines: this.routines })
  }

  private replace(next: Routine[]): void {
    const previous = this.routines
    this.routines = next
    try { this.flush() } catch (error) {
      this.routines = previous
      throw error
    }
  }
}
