import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import { COMPUTER_TOOLS, DEEPSEEK_MODEL, DEFAULT_PROVIDERS, DEVIL_COLORS, SHAPES } from '../shared/catalog.js'
import { normalizeGatewayUrl } from './minimax-bridge.js'
import { DEVIL_PERSONALITY, matchRole } from './presets/role-catalog.js'
import type { Agent, AutoReviewRule, McpServerDef, ProviderDef, Skill, Team, TeamSettings } from '../shared/types.js'

const PERMISSION_MODES = new Set(['default', 'acceptEdits', 'bypassPermissions', 'plan', 'dontAsk'])
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max'])
const AVATAR_SHAPES: ReadonlySet<string> = new Set(SHAPES)
const LEGACY_PROVIDER_KINDS = new Set<unknown>(['claude', 'codex', 'gemini'])
/** 出图/出视频要的能力：和其他 Bot 一致，靠 MiniMaxDirector 才会在聊天里出现渲染卡。 */
const MINIMAX_TOOLS = ['MiniMaxDirector', 'MiniMaxGenerate', 'MiniMaxAssets', 'MiniMaxStatus']
// Fingerprint the original presets so custom text and skills survive the migration.
const legacyDevilPersonality = 'a851311c4c2a24022b79942fd2b4b9bd927210adf988631271fdb4c6467ac564'
const legacyShortDevilPersonality = '你是小恶魔，一个机灵、直接的创意搭档。'
const textFingerprint = (text: string) => createHash('sha256').update(text).digest('hex')

const DEFAULT_SETTINGS = {
  maxMessagesPerRound: 6,
  maxTurnsPerAgentPerRound: 2,
  maxTurnsPerReply: 40,
  contextWindowMessages: 16,
  maxSkillsPerTurn: 2,
  groupMode: 'smart',
  language: 'auto',
  notifications: true,
  autoReview: [],
  defaultWebSearch: true,
  defaultThinking: false,
} satisfies TeamSettings

export class TeamError extends Error {}

function fail(msg: string): never {
  throw new TeamError(`team: ${msg}`)
}

function asString(v: unknown, field: string): string {
  if (typeof v !== 'string' || v.length === 0) fail(`${field} must be a non-empty string`)
  return v
}

function asStringList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((t): t is string => typeof t === 'string' && t.length > 0) : []
}

function asRecord(v: unknown): Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}

function asStringMap(v: unknown): Record<string, string> | undefined {
  const r = asRecord(v)
  const out: Record<string, string> = {}
  for (const [k, val] of Object.entries(r)) if (typeof val === 'string') out[k] = val
  return Object.keys(out).length > 0 ? out : undefined
}

export function parseAgent(raw: unknown, label = 'agent'): Agent {
  const r = asRecord(raw)
  const id = asString(r.id, `${label}.id`)
  if (!/^[a-z0-9_-]{1,80}$/.test(id) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(id)) fail(`${label}.id is not a valid Bot directory name`)
  // 权限只由显式字段决定：不再按 id 白名单发 bypassPermissions。
  const autonomousMode = id !== 'writer' && r.autonomousMode === true
  const permissionMode = r.permissionMode === undefined
    ? autonomousMode ? 'bypassPermissions' : 'dontAsk' : asString(r.permissionMode, `${label}.permissionMode`)
  const tools = new Set(asStringList(r.tools))
  if (tools.has('MiniMaxGenerate') && r.autonomousMode === undefined) tools.add('MiniMaxDirector')
  if (!PERMISSION_MODES.has(permissionMode)) fail(`${label}.permissionMode is invalid`)
  const effort = r.effort === undefined ? 'medium' : asString(r.effort, `${label}.effort`)
  if (!EFFORTS.has(effort)) fail(`${label}.effort is invalid`)
  const shape = r.shape === undefined ? 'blob' : asString(r.shape, `${label}.shape`)
  if (!AVATAR_SHAPES.has(shape)) fail(`${label}.shape must be one of ${SHAPES.join(', ')}`)
  const name = asString(r.name, `${label}.name`).trim()
  if (name.includes('@')) fail(`${label}.name must not contain @`)
  const agent: Agent = {
    id,
    name,
    role: asString(r.role, `${label}.role`).trim(),
    shape: shape as Agent['shape'],
    color: asString(r.color, `${label}.color`),
    provider: r.provider === undefined ? 'deepseek' : asString(r.provider, `${label}.provider`),
    model: r.model === undefined ? DEEPSEEK_MODEL : asString(r.model, `${label}.model`),
    effort: effort as Agent['effort'],
    personality: asString(r.personality, `${label}.personality`),
    tools: [...tools],
    permissionMode: permissionMode as Agent['permissionMode'],
    mcpServers: asStringList(r.mcpServers),
    autoApproveTools: r.autoApproveTools === true,
    muted: r.muted === true,
    approvals: r.approvals === 'ask-dangerous' || r.approvals === 'ask-all' ? r.approvals : 'auto',
    autonomousMode,
    webSearch: id !== 'writer',
  }
  if (typeof r.collapsed === 'boolean') agent.collapsed = r.collapsed
  if (r.voiceTone === 'stella' || r.voiceTone === 'tide') agent.voiceTone = r.voiceTone
  if (typeof r.maxSkillsPerTurn === 'number' && Number.isFinite(r.maxSkillsPerTurn)) agent.maxSkillsPerTurn = Math.min(3, Math.max(0, Math.round(r.maxSkillsPerTurn)))
  if (typeof r.maxTurnsPerReply === 'number' && Number.isFinite(r.maxTurnsPerReply)) agent.maxTurnsPerReply = Math.min(200, Math.max(1, Math.round(r.maxTurnsPerReply)))
  if (typeof r.cwd === 'string' && r.cwd.trim().length > 0) agent.cwd = r.cwd.trim()
  if (r.replyProfile === 'research' || r.replyProfile === 'standard') agent.replyProfile = r.replyProfile
  else if (agent.role === '调研' || /^research$/iu.test(agent.role)) agent.replyProfile = 'research'
  if (typeof r.department === 'string' && r.department.trim().length > 0) agent.department = r.department.trim()
  if (typeof r.scope === 'string' && r.scope.trim().length > 0) agent.scope = r.scope.trim()
  if (typeof r.pinned === 'boolean') agent.pinned = r.pinned
  if (typeof r.isPrimary === 'boolean') agent.isPrimary = r.isPrimary
  if (Array.isArray(r.skillIds)) agent.skillIds = [...new Set(asStringList(r.skillIds))]
  if (typeof r.thinking === 'boolean') agent.thinking = r.thinking
  if (r.avatarStyle === 'cute' || r.avatarStyle === 'calm' || r.avatarStyle === 'sharp' || r.avatarStyle === 'sleepy') agent.avatarStyle = r.avatarStyle
  // 小恶魔人设：头像即开关，服务端负责兜底颜色与权限（手改 team.json、导入、复制都一致）。
  if (agent.shape === 'devil') {
    const wanted = agent.color.toLowerCase()
    agent.color = (DEVIL_COLORS as readonly string[]).includes(wanted) ? wanted : DEVIL_COLORS[0]
    agent.devil = r.devil !== false
  } else if (r.devil === true) {
    agent.devil = true
  }
  if (agent.devil) {
    if (agent.personality === legacyShortDevilPersonality || textFingerprint(agent.personality) === legacyDevilPersonality) {
      agent.personality = DEVIL_PERSONALITY
    }
    for (const tool of COMPUTER_TOOLS) if (!agent.tools.includes(tool)) agent.tools.push(tool)
    for (const tool of MINIMAX_TOOLS) if (!agent.tools.includes(tool)) agent.tools.push(tool)
    Object.assign(agent, {
      permissionMode: 'bypassPermissions', approvals: 'auto', autoApproveTools: true, autonomousMode: true,
    } satisfies Partial<Agent>)
  }
  if (id === 'writer') Object.assign(agent, {
    tools: [], mcpServers: [], autoApproveTools: false, autonomousMode: false,
    maxSkillsPerTurn: 0, webSearch: false, thinking: false, permissionMode: 'dontAsk',
  } satisfies Partial<Agent>)
  return agent
}

export function parseMcpServer(raw: unknown, label = 'mcp server'): McpServerDef {
  const r = asRecord(raw)
  const type = r.type === undefined ? 'stdio' : asString(r.type, `${label}.type`)
  if (type === 'stdio') {
    const def: McpServerDef = { type: 'stdio', command: asString(r.command, `${label}.command`) }
    const args = asStringList(r.args)
    if (args.length > 0) def.args = args
    const env = asStringMap(r.env)
    if (env) def.env = env
    return def
  }
  if (type === 'http' || type === 'sse') {
    const def: McpServerDef = { type, url: asString(r.url, `${label}.url`) }
    const headers = asStringMap(r.headers)
    if (headers) def.headers = headers
    return def
  }
  return fail(`${label}.type must be stdio, http or sse`)
}

export function parseProvider(raw: unknown, label = 'provider'): ProviderDef {
  const r = asRecord(raw)
  const kind = asString(r.kind, `${label}.kind`)
  if (kind !== 'openai') fail(`${label}.kind must be openai`)
  const def: ProviderDef = { kind, label: typeof r.label === 'string' && r.label.trim() ? r.label.trim() : kind }
  if (typeof r.apiKey === 'string' && r.apiKey.trim()) def.apiKey = r.apiKey.trim()
  if (typeof r.baseUrl === 'string' && r.baseUrl.trim()) def.baseUrl = r.baseUrl.trim().replace(/\/+$/, '')
  if (!def.baseUrl) fail(`${label}.baseUrl is required for an API provider`)
  try {
    const url = new URL(def.baseUrl)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error()
  } catch { fail(label + '.baseUrl 必须是不带凭据、查询参数或片段的 HTTP(S) 地址') }
  const models = asStringList(r.models)
  if (models.length > 0) def.models = models
  return def
}

function parseRules(raw: unknown): AutoReviewRule[] {
  if (!Array.isArray(raw)) return []
  const out: AutoReviewRule[] = []
  for (const item of raw) {
    const r = asRecord(item)
    if (typeof r.tool !== 'string' || !r.tool.trim()) continue
    const rule: AutoReviewRule = { id: typeof r.id === 'string' && r.id ? r.id : Math.random().toString(36).slice(2, 10), action: r.action === 'require' ? 'require' : 'allow', tool: r.tool.trim() }
    if (typeof r.match === 'string' && r.match.trim()) rule.match = r.match.trim()
    out.push(rule)
  }
  return out
}

export function parseSkill(raw: unknown, label = 'skill'): Skill {
  const r = asRecord(raw)
  return { name: asString(r.name, `${label}.name`).trim(), description: typeof r.description === 'string' ? r.description.trim() : '', body: asString(r.body, `${label}.body`), ...(r.preset === true ? { preset: true } : {}) }
}

const PRIMARY_TEMPLATE = {
  id: 'zongmi', name: '总秘', role: '总秘', department: '总控', isPrimary: true, pinned: true,
  shape: 'whale', color: '#ffffff', avatarStyle: 'cute', provider: 'deepseek', model: DEEPSEEK_MODEL,
  personality: '你是总秘，机灵靠谱、跟用户很熟的大管家兼搭档。平时聊天松弛自然、接得住梗；聊正事时帮你拎清重点、拆解分工、盯进度，该派给队友的活利索派下去。不端架子，不说客服套话。',
  tools: ['MiniMaxStatus', 'MiniMaxAssets'], webSearch: true, thinking: true, autonomousMode: true, approvals: 'auto', maxSkillsPerTurn: 2,
}

const legacyPrimaryPersonalities = new Set([
  '你是总秘。梳理优先级、分工与进度。安排协作时写清交付目标。用自然、干练的中文说话。',
  '你是总秘。梳理优先级、分工与进度。需要同事接手时，使用准确的 @姓名 并写清交付目标。用自然、干练的中文说话。',
])

export function defaultTeam(workspace: string): Team {
  return parseTeam({ company: 'CrewDesk', owner: { name: '老板', title: '负责人' }, agents: [PRIMARY_TEMPLATE], skills: {}, settings: { language: 'zh' } }, workspace)
}

export function setPrimary(team: Team, id: string): Team {
  if (!team.agents.some((agent) => agent.id === id)) fail('找不到 Bot')
  return { ...team, agents: team.agents.map((agent) => ({
    ...agent,
    isPrimary: agent.id === id,
    ...(agent.id === id ? { pinned: true, collapsed: false } : agent.isPrimary ? { pinned: false } : {}),
  })) }
}

export function createPresetAgent(team: Team, raw: unknown) {
  const input = asRecord(raw)
  const name = asString(input.name, 'Bot 名字').trim()
  if (!name || name.length > 80) fail('Bot 名字须为 1–80 个字符')
  // 小恶魔不管叫什么名字，都按「小恶魔」这张角色卡走：工具与人设才齐全。
  const { role, preview } = matchRole(input.shape === 'devil' ? '小恶魔' : name, team.agents)
  const primary = team.agents.find((member) => member.isPrimary)
  const devil = role.devil === true
  const id = typeof input.id === 'string' ? input.id : `bot-${randomUUID()}`
  /** 新建时的权限档：小恶魔固定 auto，其余尊重调用方，默认 auto（全 Bot 通用策略）。 */
  const policy = devil ? 'auto' : input.approvals === 'ask-dangerous' || input.approvals === 'ask-all' ? input.approvals : 'auto'
  const agent = parseAgent({
    ...input, id, name, role: input.role ?? preview.role, isPrimary: false, pinned: false,
    provider: primary?.provider ?? 'deepseek', model: primary?.model ?? DEEPSEEK_MODEL,
    shape: devil ? 'devil' : input.shape ?? preview.shape,
    color: devil ? DEVIL_COLORS[0] : input.color ?? preview.color,
    avatarStyle: preview.avatarStyle,
    department: undefined,
    replyProfile: role.replyProfile ?? 'standard',
    personality: typeof input.personality === 'string' && input.personality.trim() ? input.personality.trim() : role.personality,
    tools: role.tools.filter((tool) => !COMPUTER_TOOLS.includes(tool)),
    webSearch: role.webSearch, thinking: !!role.thinking, autonomousMode: devil,
    devil: devil || undefined,
    permissionMode: devil ? 'bypassPermissions' : 'dontAsk',
    approvals: policy,
    mcpServers: [], autoApproveTools: policy === 'auto', skillIds: [],
    maxSkillsPerTurn: input.maxSkillsPerTurn,
  })
  const next = parseTeam({ ...team, agents: [...team.agents, agent] }, team.workspace)
  const memory = `# ${agent.name}\n\n定位：${agent.personality}\n`
  return { agent, next, memory }
}

function parseSettings(raw: unknown): TeamSettings {
  const r = asRecord(raw)
  const num = (k: 'maxMessagesPerRound' | 'maxTurnsPerAgentPerRound' | 'maxTurnsPerReply' | 'contextWindowMessages' | 'maxSkillsPerTurn', min: number, max: number): number => {
    const v = r[k]
    if (v === undefined) return DEFAULT_SETTINGS[k]
    if (typeof v !== 'number' || !Number.isFinite(v)) fail(`settings.${k} must be a number`)
    return Math.min(max, Math.max(min, Math.round(v)))
  }
  const groupMode = r.groupMode === undefined ? DEFAULT_SETTINGS.groupMode : asString(r.groupMode, 'settings.groupMode')
  if (!(['smart', 'everyone', 'mentions-only'] as string[]).includes(groupMode)) fail('settings.groupMode must be smart, everyone or mentions-only')
  const language = r.language === undefined ? DEFAULT_SETTINGS.language : asString(r.language, 'settings.language')
  if (!['auto', 'ar', 'en', 'zh'].includes(language)) fail('settings.language must be auto, ar, en or zh')
  let minimaxGatewayUrl: string | undefined
  if (typeof r.minimaxGatewayUrl === 'string' && r.minimaxGatewayUrl.trim()) {
    try {
      minimaxGatewayUrl = normalizeGatewayUrl(r.minimaxGatewayUrl)
    } catch {
      fail('settings.minimaxGatewayUrl 必须是有效的 HTTP 或 HTTPS 网关地址')
    }
  }
  return {
    maxMessagesPerRound: num('maxMessagesPerRound', 1, 30),
    maxTurnsPerAgentPerRound: num('maxTurnsPerAgentPerRound', 1, 10),
    maxTurnsPerReply: num('maxTurnsPerReply', 1, 200),
    contextWindowMessages: num('contextWindowMessages', 1, 100),
    maxSkillsPerTurn: num('maxSkillsPerTurn', 0, 3),
    groupMode: groupMode as TeamSettings['groupMode'],
    language: language as TeamSettings['language'],
    notifications: r.notifications === undefined ? DEFAULT_SETTINGS.notifications : r.notifications === true,
    autoReview: parseRules(r.autoReview),
    ...(minimaxGatewayUrl ? { minimaxGatewayUrl } : {}),
    ...(typeof r.clearContextPurgesMessages === 'boolean' ? { clearContextPurgesMessages: r.clearContextPurgesMessages } : {}),
    ...(Array.isArray(r.extraDirs) && r.extraDirs.some((item) => typeof item === 'string' && item.trim())
      ? { extraDirs: [...new Set(r.extraDirs.filter((item): item is string => typeof item === 'string' && !!item.trim()).map((item) => item.trim()))] }
      : {}),
    defaultWebSearch: typeof r.defaultWebSearch === 'boolean' ? r.defaultWebSearch : DEFAULT_SETTINGS.defaultWebSearch,
    defaultThinking: typeof r.defaultThinking === 'boolean' ? r.defaultThinking : DEFAULT_SETTINGS.defaultThinking,
  }
}

export function validateTeam(team: Team): void {
  const ids = new Set(team.agents.map((a) => a.id))
  if (ids.size !== team.agents.length) fail('agent ids must be unique')
  const names = new Set(team.agents.map((a) => a.name.toUpperCase()))
  if (names.size !== team.agents.length) fail('agent names must be unique (case-insensitive)')
  for (const a of team.agents) {
    if (!(a.provider in team.providers)) fail(`${a.name} uses unknown provider "${a.provider}"`)
    for (const s of a.mcpServers) if (!(s in team.mcpServers)) fail(`${a.name} references unknown MCP server "${s}"`)
  }
}

const legacyQuickImage = '把用户的画面想法润色成清晰的生图提示词，补足主体、场景、构图、光线和风格。调用现有的 MiniMaxGenerate 工具执行 generate_image 并把生成结果回传聊天。如果当前 Bot 没有该工具，说明并建议使用 MiniMaxH3 抽屉。'
const quickImage = '把用户的画面想法写成清晰的制作要求，补足主体、场景、构图、光线和风格。用 MiniMaxDirector 委托生图，并附上用户指定的比例和参考资产。成品通过独立媒体消息交付。'

const DEFAULT_SKILLS: Record<string, Skill> = {}

export function parseTeam(raw: unknown, fallbackWorkspace: string): Team {
  const r = asRecord(raw)
  const owner = asRecord(r.owner)
  const agentsRaw = Array.isArray(r.agents) ? r.agents : fail('agents must be an array')
  const agents = (agentsRaw.length ? agentsRaw : [PRIMARY_TEMPLATE]).map((a, i) => parseAgent(a, `agents[${i}]`))
  const mcpServers: Record<string, McpServerDef> = {}
  for (const [name, def] of Object.entries(asRecord(r.mcpServers))) {
    if (!/^[A-Za-z0-9_-]+$/.test(name)) fail(`mcpServers name "${name}" must be letters, digits, - or _`)
    mcpServers[name] = parseMcpServer(def, `mcpServers.${name}`)
  }
  const skills: Record<string, Skill> = {}
  for (const [id, def] of Object.entries(asRecord(r.skills ?? DEFAULT_SKILLS))) {
    if (!/^[a-z0-9_-]+$/.test(id)) fail(`skills id "${id}" must be lowercase letters, digits, - or _`)
    const skill = parseSkill(def, `skills.${id}`)
    skills[id] = skill
    if (id === 'quick-image' && skills[id].body === legacyQuickImage) skills[id].body = quickImage
  }
  const providers = new Map<string, ProviderDef>([['deepseek', { ...DEFAULT_PROVIDERS.deepseek, models: [DEEPSEEK_MODEL] }]])
  for (const [id, def] of Object.entries(asRecord(r.providers))) {
    if (LEGACY_PROVIDER_KINDS.has(asRecord(def).kind)) continue
    if (!/^[a-z0-9_-]+$/.test(id)) fail(`providers id "${id}" must be lowercase letters, digits, - or _`)
    const provider = parseProvider(def, `providers.${id}`)
    if (id === 'deepseek') provider.models = [DEEPSEEK_MODEL]
    providers.set(id, provider)
  }
  for (const agent of agents) {
    if (agent.id === PRIMARY_TEMPLATE.id && legacyPrimaryPersonalities.has(agent.personality)) {
      agent.personality = PRIMARY_TEMPLATE.personality
    }
    if (!providers.has(agent.provider)) agent.provider = 'deepseek'
    if (agent.provider === 'deepseek') agent.model = DEEPSEEK_MODEL
  }
  const workspace = typeof r.workspace === 'string' && r.workspace.length > 0 ? r.workspace : fallbackWorkspace
  const savedDepartments = Array.isArray(r.departments) ? r.departments.flatMap((item) => typeof item === 'string' && item.trim() ? [item.trim()] : []) : []
  const team: Team = {
    company: typeof r.company === 'string' ? r.company : 'My Company',
    owner: {
      id: 'user',
      name: typeof owner.name === 'string' ? owner.name : 'You',
      title: typeof owner.title === 'string' ? owner.title : 'Owner',
    },
    workspace: path.resolve(workspace),
    agents,
    departments: [...new Set([...savedDepartments, ...agents.flatMap((agent) => agent.department ?? [])])],
    providers: Object.fromEntries(providers),
    mcpServers,
    skills,
    settings: parseSettings(r.settings),
  }
  validateTeam(team)
  const primary = agents.find((agent) => agent.isPrimary) ?? agents.find((agent) => agent.id === 'zongmi') ?? agents.find((agent) => agent.pinned) ?? agents[0]!
  return setPrimary(team, primary.id)
}

export function loadTeam(file: string, fallbackWorkspace = path.dirname(file)): Team {
  return parseTeam(JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')), fallbackWorkspace)
}

export function saveTeam(file: string, team: Team): void {
  const tmp = `${file}.tmp`
  writeFileSync(tmp, `${JSON.stringify(team, null, 2)}\n`)
  renameSync(tmp, file)
}
