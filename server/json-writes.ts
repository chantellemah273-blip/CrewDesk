import { renameSync, rmSync, writeFileSync } from 'node:fs'

const lockErrors = new Set(['EPERM', 'EACCES', 'EBUSY'])
const waitBuffer = new Int32Array(new SharedArrayBuffer(4))

function isLocked(error: unknown): boolean {
  return error instanceof Error && lockErrors.has((error as NodeJS.ErrnoException).code ?? '')
}

export function replaceJson(file: string, content: string, durable: boolean, mode?: number): void {
  const temp = `${file}.${process.pid}.tmp`
  try {
    writeFileSync(temp, content, { mode, flush: durable })
    renameSync(temp, file)
  } catch (error) {
    try { rmSync(temp, { force: true }) } catch { /* A Windows lock can cover the temporary file too. */ }
    throw error
  }
}

export class JsonWrites {
  private readonly dirty = new Set<string>()
  private readonly timers = new Map<string, { handle: NodeJS.Timeout; retrying: boolean }>()

  constructor(private readonly delay: number, private readonly write: (id: string, durable: boolean) => void,
    private readonly label: string) {}

  schedule(id: string): void {
    this.dirty.add(id)
    const timer = this.timers.get(id)
    if (timer?.retrying) return
    clearTimeout(timer?.handle)
    this.later(id, this.delay, 0)
  }

  private later(id: string, delay: number, attempt: number): void {
    const handle = setTimeout(() => {
      this.timers.delete(id)
      try {
        this.write(id, false)
        this.dirty.delete(id)
      } catch (error) {
        if (isLocked(error) && attempt < 5) this.later(id, 75 * 2 ** attempt, attempt + 1)
        else console.error(`[${this.label}] 暂未写入磁盘：${id}`, error)
      }
    }, delay).unref()
    this.timers.set(id, { handle, retrying: attempt > 0 })
  }

  flush(id: string, write: (id: string, durable: boolean) => void = this.write): void {
    clearTimeout(this.timers.get(id)?.handle)
    this.timers.delete(id)
    for (let attempt = 0; ; attempt++) {
      try {
        write(id, true)
        this.dirty.delete(id)
        return
      } catch (error) {
        if (!isLocked(error) || attempt >= 5) throw error
        // Critical writes must be visible to a new reader before returning.
        Atomics.wait(waitBuffer, 0, 0, 15 * 2 ** attempt)
      }
    }
  }

  flushAll(): void {
    const errors: unknown[] = []
    for (const id of this.dirty) {
      try { this.flush(id) } catch (error) { errors.push(error) }
    }
    if (errors.length) throw new AggregateError(errors, `[${this.label}] 部分记录未能写入磁盘`)
  }

  discard(id: string): void {
    clearTimeout(this.timers.get(id)?.handle)
    this.timers.delete(id)
    this.dirty.delete(id)
  }
}
