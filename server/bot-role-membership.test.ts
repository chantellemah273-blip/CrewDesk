import assert from 'node:assert/strict'
import test from 'node:test'
import { DEEPSEEK_MODEL, DEEPSEEK_PROVIDER } from '../shared/catalog.js'
import { buildSystemPrompt, buildTurnPrompt, skillsFor } from './prompt.js'
import { createPresetAgent, defaultTeam, parseProvider, parseTeam, TeamError } from './team.js'

test('legacy team providers fall back to DeepSeek in memory and leave compatible APIs intact', () => {
  const base = defaultTeam(process.cwd())
  const primary = base.agents[0]!
  const relay = { kind: 'openai', label: 'Relay', baseUrl: 'https://relay.example.test/v1', models: ['relay-model'] }
  const providers = { claude: { kind: 'claude' }, 'work-codex': { kind: 'codex' }, gemini: { kind: 'gemini' }, relay }
  const raw = {
    ...base, providers,
    agents: [
      { ...primary, provider: 'claude', model: 'old-claude-model' },
      { ...primary, id: 'worker', name: 'Worker', provider: 'work-codex', model: 'old-codex-model' },
      { ...primary, id: 'helper', name: 'Helper', provider: 'gemini', model: 'old-gemini-model' },
      { ...primary, id: 'relay', name: 'Relay', provider: 'relay', model: 'relay-model' },
    ],
  }
  const before = structuredClone(raw)
  const parsed = parseTeam(raw, base.workspace)
  assert.deepEqual(parsed.providers, { deepseek: DEEPSEEK_PROVIDER, relay })
  assert.deepEqual(parsed.agents.map(({ provider, model }) => [provider, model]), [
    ['deepseek', DEEPSEEK_MODEL], ['deepseek', DEEPSEEK_MODEL], ['deepseek', DEEPSEEK_MODEL], ['relay', 'relay-model'],
  ])
  assert.deepEqual(raw, before)
  const deepseek = { ...DEEPSEEK_PROVIDER, baseUrl: 'https://deepseek.example.test/v1' }
  assert.deepEqual(parseTeam({ ...raw, providers: { ...providers, deepseek } }, base.workspace).providers.deepseek, deepseek)
})

test('saving a provider requires OpenAI-compatible kind and an endpoint', () => {
  for (const kind of ['claude', 'codex', 'gemini', 'future-unknown']) {
    assert.throws(() => parseProvider({ kind, baseUrl: 'https://relay.example.test/v1' }), TeamError)
  }
  assert.throws(() => parseProvider({ kind: 'openai' }), /baseUrl is required/)
})

test('preset creation never assigns a group and group membership stays out of prompts', () => {
  const base = defaultTeam(process.cwd())
  const raw = { id: 'fixture-bot', name: '秘书' }
  const empty = createPresetAgent(base, raw)
  const requested = createPresetAgent(base, { ...raw, department: '新组' })
  assert.equal(empty.agent.department, undefined)
  assert.deepEqual(requested, empty)
  assert.deepEqual(empty.agent.skillIds, [])
  assert.deepEqual(empty.next.departments, base.departments)
  const placed = { ...empty.agent, department: '私有分类' }
  const grouped = parseTeam({ ...empty.next, agents: [base.agents[0], placed] }, base.workspace)
  const conversation = { id: 'dm-fixture-bot', kind: 'dm' as const, name: '秘书', memberIds: ['user', raw.id], sessions: {}, messages: [] }
  assert.deepEqual(skillsFor(empty.next, empty.agent), skillsFor(grouped, placed))
  assert.equal(buildSystemPrompt(empty.next, conversation, empty.agent), buildSystemPrompt(grouped, conversation, placed))
  assert.equal(buildTurnPrompt(empty.next, conversation, empty.agent, false), buildTurnPrompt(grouped, conversation, placed, false))
  const peer = { ...base.agents[0]!, role: '隐藏的岗位', scope: '隐藏的职责' }
  const prompt = buildSystemPrompt({ ...grouped, agents: [peer, placed] },
    { ...conversation, kind: 'group', memberIds: [...conversation.memberIds, peer.id] }, placed)
  assert.match(prompt, /^- 总秘$/m)
  assert.doesNotMatch(prompt, /隐藏的岗位|隐藏的职责/)
})

test('old computer checkbox does not alter profile or skill selection', () => {
  const base = defaultTeam(process.cwd())
  const inferred = createPresetAgent(base, { id: 'fixture', name: '编程助手' })
  const approved = createPresetAgent(base, { id: 'fixture', name: '编程助手', enableLocalTools: true })
  assert.deepEqual(inferred.agent.skillIds, [])
  assert.deepEqual(inferred.next.skills, {})
  assert.equal(inferred.agent.tools.includes('Bash'), false)
  assert.equal(inferred.agent.autonomousMode, false)
  assert.deepEqual(approved, inferred)
  assert.deepEqual(parseTeam(approved.next, base.workspace).agents[0], base.agents[0])
  const { agent } = createPresetAgent(base, { id: 'research-fixture', name: '信息搜集' })
  assert.equal(agent.replyProfile, 'research')
  assert.equal(agent.department, undefined)
})

test('存量总秘和小恶魔只迁移完全匹配的旧官方人设', () => {
  const { next: team, agent: devil } = createPresetAgent(defaultTeam(process.cwd()), { name: '小恶魔' })
  const primary = team.agents[0]!
  const oldDevil = '你是小恶魔，一个机灵、直接的创意搭档。'
  const migrate = (primaryText: string, devilText: string) => parseTeam({
    ...team,
    agents: [{ ...primary, personality: primaryText }, { ...devil, personality: devilText }],
  }, team.workspace).agents.map((agent) => agent.personality)

  const oldPrimary = '你是总秘。梳理优先级、分工与进度。安排协作时写清交付目标。用自然、干练的中文说话。'
  const oldExample = '你是总秘。梳理优先级、分工与进度。需要同事接手时，使用准确的 @姓名 并写清交付目标。用自然、干练的中文说话。'
  for (const oldText of [oldPrimary, oldExample]) {
    assert.deepEqual(migrate(oldText, oldDevil), [primary.personality, devil.personality])
  }
  const custom = [`${oldPrimary}叫我阿晨。`, `${oldDevil}只用广东话。`] as const
  assert.deepEqual(migrate(...custom), custom)
})
