import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isVisibleChatMessage } from '../client/src/message-visibility.js'
import { initialState, reducer } from '../client/src/state.js'
import type { AppState, Conversation, Message, ServerEvent } from '../shared/types.js'
import { currentCursor, emit, subscribe } from './events.js'
import { defaultTeam } from './team.js'

const conversation: Conversation = {
  id: 'dm-zongmi', kind: 'dm', name: '总秘', memberIds: ['user', 'zongmi'], messages: [], sessions: {},
}

function snapshot(bootId: string, seq: number, conversations = [conversation]): AppState {
  return { bootId, seq, conversations, team: defaultTeam(process.cwd()), busy: [],
    usage: initialState.usage, approvals: [], routines: [] }
}

test('The chat UI hides routine triggers while preserving their Bot replies and the stored trigger', () => {
  const trigger: Message = { id: 'trigger', conversationId: conversation.id, authorId: 'routine', routineId: 'daily',
    status: 'done', text: '⏰ 日报\n执行指令', createdAt: 10 }
  const reply: Message = { ...trigger, id: 'reply', authorId: 'zongmi', text: '日报已整理。', createdAt: 11 }
  const state = reducer(initialState, { type: 'state', state: snapshot('boot-a', 0, [{ ...conversation, messages: [trigger, reply] }]) })
  const messages = state.conversations[0]!.messages
  assert.deepEqual([trigger].filter(isVisibleChatMessage), [])
  assert.deepEqual(messages.filter(isVisibleChatMessage), [reply])
  assert.deepEqual(messages, [trigger, reply])
})

test('An emitted event advances the current process cursor even across different event kinds', () => {
  const before = currentCursor()
  const seen: ReturnType<typeof currentCursor>[] = []
  const close = subscribe((event) => { if (event.bootId && event.seq !== undefined) seen.push({ bootId: event.bootId, seq: event.seq }) })
  try {
    emit({ type: 'routines', routines: [] })
    emit({ type: 'round', conversationId: conversation.id, running: true })
    assert.deepEqual(seen, [{ ...before, seq: before.seq + 1 }, { ...before, seq: before.seq + 2 }])
    assert.deepEqual(currentCursor(), seen[1])
  } finally { close() }
})

test('Late snapshots and duplicate events cannot erase or repeat an orphan delta', () => {
  const before = reducer(initialState, { type: 'state', state: snapshot('boot-a', 7) })
  const delta = { type: 'message:delta' as const, bootId: 'boot-a', seq: 9, conversationId: conversation.id, messageId: 'reply', delta: '第一段' }
  const during = reducer(before, { type: 'event', event: delta })
  assert.equal(during.seq, 9)
  assert.deepEqual(during.conversations[0]?.messages[0], {
    id: 'reply', conversationId: conversation.id, authorId: 'zongmi', text: '第一段',
    status: 'streaming', streamPhase: 'speaking', createdAt: during.conversations[0]?.messages[0]?.createdAt,
  })
  assert.equal(reducer(during, { type: 'state', state: snapshot('boot-a', 8, []) }), during)
  assert.equal(reducer(during, { type: 'event', event: delta }), during)
  const later = reducer(during, { type: 'event', event: { ...delta, seq: 10, delta: '第二段' } })
  assert.equal(later.conversations[0]?.messages[0]?.text, '第一段第二段')
  const done = reducer(later, { type: 'event', event: { bootId: 'boot-a', seq: 11, type: 'message:done',
    message: { ...later.conversations[0]!.messages[0]!, text: '完整正文', status: 'done' } } })
  assert.equal(done.conversations[0]?.messages.length, 1)
  assert.equal(done.conversations[0]?.messages[0]?.text, '完整正文')
  const restarted = reducer(done, { type: 'state', state: snapshot('boot-b', 1) })
  assert.equal(restarted.bootId, 'boot-b')
  assert.equal(restarted.seq, 1)
  assert.equal(restarted.conversations[0]?.messages.length, 0)
  const restartedDelta = reducer(done, { type: 'event', event: { ...delta, bootId: 'boot-c', seq: 1, messageId: 'new' } })
  assert.equal(restartedDelta.bootId, 'boot-c')
  assert.equal(restartedDelta.seq, 1)
  assert.equal(restartedDelta.conversations[0]?.messages.at(-1)?.id, 'new')
})

test('A resequenced reply moves behind the acknowledgement before its first visible delta', () => {
  const placeholder: Message = { id: 'reply', conversationId: conversation.id, authorId: 'zongmi',
    text: '', status: 'streaming', seq: 1, createdAt: 10 }
  const ack: Message = { ...placeholder, id: 'ack', text: '我去查下资料，马上回你。', status: 'done', seq: 2, createdAt: 20 }
  const moved = { ...placeholder, seq: 3, createdAt: ack.createdAt }
  const done: Message = { ...moved, status: 'done', text: '完整回答。' }
  let state = reducer(initialState, { type: 'state', state: snapshot('boot-a', 0) })
  const receive = (event: ServerEvent) => { state = reducer(state, { type: 'event', event: { ...event, bootId: 'boot-a', seq: state.seq + 1 } }) }
  receive({ type: 'message:start', message: placeholder })
  receive({ type: 'message:done', message: ack })
  assert.deepEqual(state.conversations[0]?.messages, [placeholder, ack])
  receive({ type: 'message:start', message: moved })
  assert.deepEqual(state.conversations[0]?.messages, [ack, moved])
  receive({ type: 'message:delta', conversationId: conversation.id, messageId: moved.id, delta: done.text })
  assert.equal(state.conversations[0]?.messages.at(-1)?.text, done.text)
  receive({ type: 'message:done', message: done })
  assert.deepEqual(state.conversations[0]?.messages, [ack, done])
})

test('Conversation events keep other threads and clear only the affected busy and typing state', () => {
  const group: Conversation = { ...conversation, id: 'new-group', kind: 'group', name: '回归群' }
  let state = reducer(initialState, { type: 'state', state: snapshot('boot-a', 0) })
  const receive = (event: ServerEvent) => { state = reducer(state, { type: 'event', event: { ...event, bootId: 'boot-a', seq: state.seq + 1 } }) }
  receive({ type: 'conversation:upsert', conversation: group })
  assert.deepEqual(state.conversations, [conversation, group])
  for (const id of [conversation.id, group.id]) {
    receive({ type: 'round', conversationId: id, running: true })
    receive({ type: 'typing', conversationId: id, agentId: 'zongmi', on: true })
  }
  const renamed = { ...group, name: '已改名' }
  receive({ type: 'conversation:upsert', conversation: renamed })
  assert.deepEqual(state.conversations, [conversation, renamed])
  assert.equal(state.conversations[0], conversation)
  assert.deepEqual(state.typing.get(group.id), new Set(['zongmi']))
  receive({ type: 'conversation:upsert', conversation: { ...renamed, contextClearedAt: 42 } })
  assert.equal(state.typing.has(group.id), false)
  receive({ type: 'typing', conversationId: group.id, agentId: 'zongmi', on: true })
  receive({ type: 'conversation:delete', conversationId: group.id })
  assert.deepEqual(state.conversations, [conversation])
  assert.deepEqual(state.busy, new Set([conversation.id]))
  assert.deepEqual([...state.typing], [[conversation.id, new Set(['zongmi'])]])
  assert.equal(reducer(state, { type: 'event', event: {
    type: 'conversation:upsert', conversation: renamed, bootId: 'boot-a', seq: state.seq - 1,
  } }), state)
})
