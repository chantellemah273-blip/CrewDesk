import assert from 'node:assert/strict'
import fs, { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import { subscribe } from './events.js'
import { Routines } from './routines.js'
import type { Routine } from '../shared/types.js'

const input = {
  id: 'morning', name: '晨报', agentId: 'worker', conversationId: 'dm-worker',
  instruction: '发送晨报', createdByBotId: 'worker', cron: '0 9 * * *',
}

function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), 'grok-routine-test-'))
  const file = path.join(dir, 'routines.json')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return { dir, file, disk: (): unknown => JSON.parse(readFileSync(file, 'utf8')) }
}

test('Routine startup repairs a bare object, filters malformed records and recovers from broken JSON', (t) => {
  const { dir, file, disk } = fixture(t)
  writeFileSync(file, '\uFEFF' + JSON.stringify(input))
  const run = async () => ({})
  const repaired = new Routines(dir, run)
  assert.equal(repaired.list().length, 1)
  assert.equal(repaired.get(input.id)?.name, input.name)
  assert.deepEqual(repaired.get(input.id)?.runs, [])
  assert.deepEqual(disk(), repaired.list())

  const invalidCron = { ...input, id: 'bad-cron', cron: 'bad', nextRunAt: Date.now() + 60_000 }
  writeFileSync(file, JSON.stringify([input, false, null, {}, { ...input, id: ' ' }, invalidCron]))
  const filtered = new Routines(dir, run)
  assert.deepEqual(filtered.list().map(({ id }) => id), ['morning', 'bad-cron'])
  assert.equal(filtered.get('bad-cron')?.nextRunAt, undefined)
  assert.deepEqual(disk(), filtered.list())

  for (const value of ['[{', '42', 'null', '{}']) {
    writeFileSync(file, value)
    assert.deepEqual(new Routines(dir, run).list(), [])
    assert.deepEqual(disk(), [])
  }
})

test('Routine updates commit and broadcast the recalculated schedule and reject invalid changes atomically', (t) => {
  const { dir, disk } = fixture(t)
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2030, 0, 2, 8) })
  const routines = new Routines(dir, async () => ({}))
  const original = routines.createFromBot(input)
  assert.equal(original.nextRunAt, new Date(2030, 0, 2, 9).getTime())
  const events: Routine[][] = []
  t.after(subscribe((event) => { if (event.type === 'routines') events.push(structuredClone(event.routines)) }))
  const noon = routines.update(input.id, { cron: '0 12 * * *' })
  assert.equal(noon?.nextRunAt, new Date(2030, 0, 2, 12).getTime())
  assert.deepEqual(disk(), [noon])
  assert.deepEqual(events, [[noon]])

  for (const cron of ['invalid', '0 25 * * *', '0 9 1 * 1', '0 9 31 2 *', '0, 9 * * *']) {
    assert.throws(() => routines.update(input.id, { cron, name: '未提交' }), /cron/)
  }
  assert.throws(() => routines.update(input.id, { cron: '0 12 * * *', runAt: Date.now() + 3000 }), /不能同时/)
  assert.throws(() => routines.update(input.id, { runAt: NaN }), /有效毫秒时间戳/)
  assert.throws(() => routines.update(input.id, { runAt: Date.now() }), /未来/)
  assert.throws(() => routines.update(input.id, { cron: '' }), /下次执行时间/)
  assert.equal(routines.get(input.id), noon)
  assert.deepEqual(disk(), [noon])
  assert.equal(events.length, 1)
  assert.equal(routines.update('unknown', { name: '找不到' }), undefined)

  const runAt = Date.now() + 60_000
  const once = routines.update(input.id, { runAt, enabled: false })
  assert.equal(once?.cron, '')
  assert.equal(once.runAt, runAt)
  assert.equal(once.nextRunAt, undefined)
  assert.equal(once.enabled, false)
  assert.equal(routines.update(input.id, { enabled: true })?.nextRunAt, runAt)
  const recurring = routines.update(input.id, { cron: '0 9 * * *', runAt: null })
  assert.ok(recurring && !Object.hasOwn(recurring, 'runAt'))
  assert.equal(recurring.nextRunAt, original.nextRunAt)
  assert.deepEqual(disk(), [recurring])
  assert.deepEqual(events.at(-1), [recurring])
})

test('A rescheduled one-off fires on the running timer and preserves an in-flight run record', async (t) => {
  const { dir, disk } = fixture(t)
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: new Date(2030, 0, 2, 8) })
  let finishFirst: (result: { messageId: string }) => void = () => {}
  const first = new Promise<{ messageId: string }>((resolve) => { finishFirst = resolve })
  const calls: number[] = []
  const routines = new Routines(dir, async () => {
    calls.push(Date.now())
    return calls.length === 1 ? first : { messageId: 'second' }
  })
  routines.createFromBot(input)
  routines.start()
  const firstAt = Date.now() + 20_000
  routines.update(input.id, { runAt: firstAt })
  t.mock.timers.tick(20_000)
  assert.deepEqual(calls, [firstAt])
  assert.equal(routines.get(input.id)?.enabled, false)

  const secondAt = Date.now() + 40_000
  const moved = routines.update(input.id, { runAt: secondAt })
  assert.equal(moved?.enabled, true)
  assert.equal(moved.nextRunAt, secondAt)
  assert.ok(!Object.hasOwn(moved, 'lastRunAt'))
  finishFirst({ messageId: 'first' })
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(routines.get(input.id)?.runs[0]?.messageId, 'first')
  assert.equal(routines.get(input.id)?.nextRunAt, secondAt)
  assert.equal(routines.get(input.id)?.lastRunAt, undefined)
  t.mock.timers.tick(40_000)
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.deepEqual(calls, [firstAt, secondAt])
  assert.equal(routines.get(input.id)?.enabled, false)
  assert.equal(routines.get(input.id)?.nextRunAt, undefined)
  assert.deepEqual(routines.get(input.id)?.runs.map((run) => run.messageId), ['second', 'first'])
  assert.deepEqual(disk(), routines.list())
})

test('Routine writes retry transient Windows locks and leave memory and SSE intact on a failed replacement', (t) => {
  const { dir, file, disk } = fixture(t)
  const routines = new Routines(dir, async () => ({}))
  routines.createFromBot(input)
  const events: Routine[][] = []
  t.after(subscribe((event) => { if (event.type === 'routines') events.push(event.routines) }))
  const nativeRename = fs.renameSync
  const errors = ['EPERM', 'EACCES', 'EBUSY']
  const rename = t.mock.method(fs, 'renameSync', (from: string, to: string) => {
    const code = to === file ? errors.shift() : undefined
    if (code) throw Object.assign(new Error(code), { code })
    nativeRename(from, to)
  })
  syncBuiltinESMExports()
  t.after(() => { rename.mock.restore(); syncBuiltinESMExports() })

  const saved = routines.update(input.id, { name: '已保存' })
  assert.equal(rename.mock.callCount(), 4)
  assert.deepEqual(disk(), [saved])
  assert.deepEqual(events, [[saved]])

  errors.push('EIO')
  assert.throws(() => routines.update(input.id, { name: '写入失败' }), /EIO/)
  assert.equal(rename.mock.callCount(), 5)
  assert.equal(routines.get(input.id), saved)
  assert.deepEqual(disk(), [saved])
  assert.deepEqual(events, [[saved]])
})
