import { CREATURE_SHAPES, REACTION_EMOJIS } from '../../shared/catalog.js'
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync, statSync, writeFileSync, mkdirSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { botMemoryTargets, type BotMemory } from '../bot-memory.js'
import { getMiniMaxAsset, inspectMiniMaxWorkbench, listMiniMaxAssets, MiniMaxError, MINIMAX_ASSETS_MAX_LIMIT, MINIMAX_TOOLS, parseDirectorInput, parseMiniMaxJobInput, runMiniMaxDirector, submitAndWaitMiniMaxJob, type MiniMaxJobInput } from '../minimax-bridge.js'
import { RENDER_ASPECT_RATIOS, type Agent, type DirectorInput, type Message, type MessageMedia, type RenderTask, type Skill, type TeamSettings } from '../../shared/types.js'
import { clipboard, extractReadableHtml, fetchText, httpUrl, listDirectory, openPath, runShell, systemInfo } from './computer-tools.js'

export type OptionalToolGroup = 'computer' | 'minimax' | 'team_admin'
export const TOOL_GROUP_LABELS: Record<OptionalToolGroup, string> = {
  computer: '本机文件和命令',
  minimax: '画图和视频工作台',
  team_admin: '定时任务、建群和子任务',
}
export const TOOL_GROUPS: Record<'core' | OptionalToolGroup, readonly string[]> = {
  core: ['WebResearch', 'FetchUrl', 'BotMemoryRead', 'BotMemoryWrite', 'LoadSkill', 'ListBots', 'MessageBot', 'ReactToMessage', 'UnlockTools'],
  computer: ['read_file', 'search_files', 'write_file', 'edit_file', 'run_command', 'ListDir', 'OpenPath', 'Clipboard', 'SystemInfo'],
  minimax: ['MiniMaxDirector', 'MiniMaxGenerate', 'MiniMaxAssets', 'MiniMaxStatus'],
  team_admin: ['ManageRoutine', 'CreateBot', 'CreateGroupChat', 'SpawnSubAgent'],
}

export function toolGroupFor(name: string): 'core' | OptionalToolGroup | undefined {
  for (const [group, names] of Object.entries(TOOL_GROUPS)) {
    if (names.includes(name)) return group as 'core' | OptionalToolGroup
  }
  return undefined
}

/** Locally executed tools with stable names for permissions and agent configuration. */
export interface LocalTool {
  name: string
  permissionName: string
  description: string
  parameters: Record<string, unknown>
}

export const LOCAL_TOOLS: LocalTool[] = [

  {
    name: 'ReactToMessage', permissionName: 'ReactToMessage', description: '给消息贴表情。',
    parameters: { type: 'object', properties: { emoji: { enum: REACTION_EMOJIS }, messageId: { type: 'string' } }, required: ['emoji'] },
  },
  {
    name: 'ListBots', permissionName: 'ListBots',
    description: '查询团队成员及分组。',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'CreateBot', permissionName: 'CreateBot', description: '创建团队 Bot。',
    parameters: { type: 'object', properties: { name: { type: 'string' },
      role: { type: 'string' }, personality: { type: 'string' }, shape: { enum: CREATURE_SHAPES }, color: { type: 'string' } }, required: ['name'] },
  },
  {
    name: 'CreateGroupChat', permissionName: 'CreateGroupChat', description: '建群，可附开场任务。',
    parameters: { type: 'object', properties: { name: { type: 'string' }, memberNamesOrIds: { type: 'array', items: { type: 'string' } },
      initialMessage: { type: 'string' } }, required: ['name', 'memberNamesOrIds'] },
  },
  {
    name: 'MessageBot', permissionName: 'MessageBot', description: '派活，可等待结果。',
    parameters: { type: 'object', properties: { targets: { type: 'array', items: { type: 'string' } }, message: { type: 'string' },
      waitForReply: { type: 'boolean' } }, required: ['targets', 'message'] },
  },
  {
    name: 'ManageRoutine', permissionName: 'ManageRoutine',
    description: '查询、创建、修改或删除定时任务，修改后立即生效并同步任务栏，无需重启。',
    parameters: { type: 'object', properties: {
      action: { type: 'string', enum: ['list', 'create', 'update', 'delete'] },
      id: { type: 'string', description: '任务 ID，可改用 name 精确匹配。' },
      name: { type: 'string', description: '任务名。有 ID 时可用于重命名。' },
      newName: { type: 'string', description: '重命名。' },
      instruction: { type: 'string', description: '到点执行的内容。' },
      cron: { type: 'string', description: '5 段本地 cron，例如每天 12 点填 0 12 * * *。' },
      localRunAt: { type: 'string', description: '一次性任务的本地时间，格式为 YYYY-MM-DDTHH:mm。' },
      delayMinutes: { type: 'integer', minimum: 1, description: '相对分钟数。' },
      agentId: { type: 'string', description: '执行 Bot 的 ID 或名称，默认当前 Bot。' },
      enabled: { type: 'boolean', description: '启用或暂停。' },
    }, required: ['action'] },
  },

  {
    name: 'SpawnSubAgent', permissionName: 'SpawnSubAgent', description: '并行委派至多三个子任务。',
    parameters: { type: 'object', properties: { tasks: { type: 'array', minItems: 1, maxItems: 3, items: { type: 'object',
      properties: { title: { type: 'string' }, instruction: { type: 'string' }, effort: { enum: ['low', 'high'] }, allowTools: { type: 'boolean' } },
      required: ['title', 'instruction'],
    } } }, required: ['tasks'] },
  },
  {
    name: 'MiniMaxDirector', permissionName: 'MiniMaxDirector',
    description: '托导演做视频成片或单图；拍短片/多镜视频（含指定画风或模型要求）必须整单交导演，勿手动用 MiniMaxGenerate 拆图。',
    parameters: { type: 'object', properties: {
      task: { type: 'string' }, kind: { enum: ['image', 'video'] }, aspectRatio: { enum: RENDER_ASPECT_RATIOS },
      referenceAssetIds: { type: 'array', items: { type: 'string' } }, projectName: { type: 'string' }, premise: { type: 'string' },
      audioPrompt: { type: 'string' },
    }, required: ['task', 'kind'] },
  },
  {
    name: 'LoadSkill', permissionName: 'LoadSkill', description: '读取指定技能。',
    parameters: { type: 'object', properties: { skillId: { type: 'string' } }, required: ['skillId'] },
  },
  {
    name: 'UnlockTools', permissionName: 'UnlockTools',
    description: '按需开启工具组。',
    parameters: { type: 'object', properties: { groups: { type: 'array', items: { enum: ['computer', 'minimax', 'team_admin'] }, minItems: 1 } }, required: ['groups'] },
  },
  {
    name: 'BotMemoryRead', permissionName: 'BotMemoryRead', description: '查记忆、项目、日志或免日期关键词检索（target=search），主 Bot 可查全队。',
    parameters: { type: 'object', properties: {
      botId: { type: 'string' }, target: { enum: ['search', 'memory', 'projects', 'project', 'logs', 'log'] },
      name: { type: 'string' }, date: { type: 'string' }, query: { type: 'string' }, days: { type: 'integer' }, offset: { type: 'integer' },
    } },
  },
  {
    name: 'BotMemoryWrite', permissionName: 'BotMemoryWrite', description: '更新长期记忆（仅记稳定偏好/规则，禁记临时搜索）或项目笔记。',
    parameters: { type: 'object', properties: {
      target: { enum: ['memory', 'project'] }, name: { type: 'string' }, content: { type: 'string' },
      mode: { enum: ['append', 'replace'] }, confirmShrink: { type: 'boolean' },
    }, required: ['target', 'content'] },
  },
  {
    name: 'ListDir', permissionName: 'ListDir', description: '按深度及 glob 列目录。',
    parameters: { type: 'object', properties: { path: { type: 'string' }, pattern: { type: 'string' }, depth: { type: 'integer', minimum: 1, maximum: 6 }, limit: { type: 'integer', minimum: 1, maximum: 300 } } },
  },
  {
    name: 'OpenPath', permissionName: 'OpenPath', description: '用默认程序打开路径或网址。',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
  {
    name: 'Clipboard', permissionName: 'Clipboard', description: '读写桌面剪贴板。',
    parameters: { type: 'object', properties: { operation: { enum: ['read', 'write'] }, text: { type: 'string' } }, required: ['operation'] },
  },
  {
    name: 'SystemInfo', permissionName: 'SystemInfo', description: '查系统资源和监听端口。',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'WebResearch', permissionName: 'WebResearch', description: '联网检索并核验官方一手来源，返回核实摘要与出处链接。',
    parameters: { type: 'object', properties: { query: { type: 'string' }, focus: { type: 'string' } }, required: ['query'] },
  },
  {
    name: 'FetchUrl', permissionName: 'FetchUrl', description: '请求 HTTP 接口或读取网页正文（HTML 自动清洗导航与脚本）。',
    parameters: { type: 'object', properties: { url: { type: 'string' }, method: { enum: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] }, body: { type: 'string' } }, required: ['url'] },
  },
  {
    name: 'MiniMaxStatus',
    permissionName: 'MiniMaxStatus',
    description: '查工作台队列、GPU步数、可用模型与当前画布各节点进度。',
    parameters: { type: 'object', properties: { canvasId: { type: 'string' } } },
  },
  {
    name: 'MiniMaxAssets',
    permissionName: 'MiniMaxAssets',
    description: '查素材ID；仅在用户主动要提前看图时才传 sendAssetIds 发图。',
    parameters: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: MINIMAX_ASSETS_MAX_LIMIT },
      sendAssetIds: { type: 'array', items: { type: 'string' } } } },
  },
  {
    name: 'MiniMaxGenerate',
    permissionName: 'MiniMaxGenerate',
    description: '仅单张直连 LoRA 生图/改图/超分；勿用于拍视频或拆发定妆图。',
    parameters: {
      type: 'object',
      properties: {
        tool: { type: 'string', enum: MINIMAX_TOOLS },
        prompt: { type: 'string' },
        model_id: { type: 'string' },
        aspect_ratio: { type: 'string' }, quality: { type: 'string' }, count: { type: 'integer', minimum: 1 },
        reference_asset_ids: { type: 'array', items: { type: 'string' } },
        source_asset_id: { type: 'string' },
        loras: {
          type: 'array',
          items: { type: 'object', properties: { id: { type: 'string' }, strength: { type: 'number' } }, required: ['id'] },
        },
      },
      required: ['tool', 'prompt'],
    },
  },
  {
    name: 'read_file',
    permissionName: 'Read',
    description: '读 UTF-8 文本，每页 400 行。',
    parameters: { type: 'object', properties: { path: { type: 'string' }, offset: { type: 'integer' } }, required: ['path'] },
  },
  {
    name: 'search_files',
    permissionName: 'Grep',
    description: '正则搜文件内容。',
    parameters: { type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string' } }, required: ['pattern'] },
  },
  {
    name: 'run_command',
    permissionName: 'Bash',
    description: '在工作目录运行命令，默认 20 秒。',
    parameters: { type: 'object', properties: { command: { type: 'string' }, description: { type: 'string' }, cwd: { type: 'string' }, timeoutSeconds: { type: 'integer', minimum: 1, maximum: 180 } }, required: ['command'] },
  },
  {
    name: 'write_file',
    permissionName: 'Write',
    description: '创建或覆盖文本文件。',
    parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
  },
  {
    name: 'edit_file',
    permissionName: 'Edit',
    description: '替换唯一匹配的旧文本。',
    parameters: { type: 'object', properties: { path: { type: 'string' }, old_text: { type: 'string' }, new_text: { type: 'string' } }, required: ['path', 'old_text', 'new_text'] },
  },
]

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'coverage', '.turbo'])

function resolveInside(cwd: string, p: string, allowOutside: boolean): string {
  const abs = path.resolve(cwd, p)
  if (!allowOutside) {
    const check = (root: string, file: string) => {
      const rel = path.relative(root, file)
      if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new Error(`Path is outside the working folder: ${p}`)
    }
    check(cwd, abs)
    let parent = abs
    while (!existsSync(parent) && path.dirname(parent) !== parent) parent = path.dirname(parent)
    check(realpathSync(cwd), realpathSync(parent))
  }
  return abs
}

function globToRegex(glob: string): RegExp {
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++
        if (glob[i + 1] === '/') {
          re += '(?:.*/)?'
          i++
        } else re += '.*'
      } else re += '[^/]*'
    } else if (c === '?') re += '[^/]'
    else if (c && /[.+^${}()|[\]\\]/.test(c)) re += `\\${c}`
    else re += c
  }
  return new RegExp(`^${re}$`)
}

function walk(root: string, max: number, visit: (abs: string, rel: string) => boolean, isProtected: (file: string) => boolean): void {
  let count = 0
  const stack = [root]
  while (stack.length > 0 && count < max) {
    const dir = stack.pop()
    if (!dir) break
    let entries: string[]
    try {
      if (lstatSync(dir).isSymbolicLink()) continue
      entries = readdirSync(dir)
    } catch {
      continue
    }
    for (const name of entries) {
      if (SKIP_DIRS.has(name)) continue
      const abs = path.join(dir, name)
      if (isProtected(abs)) continue
      let st
      try {
        st = lstatSync(abs)
      } catch {
        continue
      }
      if (st.isSymbolicLink()) continue
      if (st.isDirectory()) stack.push(abs)
      else if (st.isFile()) {
        if (visit(abs, path.relative(root, abs).split(path.sep).join('/'))) count++
        if (count >= max) return
      }
    }
  }
}

export function summarizeLocalTool(name: string, args: Record<string, unknown>): string {
  const s = (k: string): string => (typeof args[k] === 'string' ? (args[k] as string) : '')
  switch (name) {
    case 'read_file':
      return `Read ${s('path')}`
    case 'list_files':
      return `Glob ${s('pattern')}`
    case 'search_files':
      return `Grep ${s('pattern')}`
    case 'run_command':
      return `Bash ${s('description') || s('command')}`.slice(0, 160)
    case 'write_file':
      return `Write ${s('path')}`
    case 'edit_file':
      return `Edit ${s('path')}`
    case 'FetchUrl':
      return `Fetching ${s('url')}`
    case 'fetch_url':
      return `Fetching ${s('url')}`
    case 'WebResearch':
      return `联网查证：${s('query').slice(0, 80)}`
    case 'UnlockTools':
      return `解锁工具组：${Array.isArray(args.groups) ? args.groups.join('、') : ''}`
    default:
      return name
  }
}

export function createSkillLoader(skills: Record<string, Skill>, max: number, explicitSkillId?: string) {
  const loaded = new Set(explicitSkillId ? [explicitSkillId] : [])
  return (id: string): string => {
    if (loaded.has(id)) return '此技能已在本轮激活，请沿用已加载的指令。'
    if (loaded.size >= max) return `本轮已达到最多使用 ${max} 个技能的上限，请直接基于已有信息完成任务`
    const skill = Object.hasOwn(skills, id) ? skills[id] : undefined
    if (!skill) return '技能不存在，请使用目录中的 ID。'
    loaded.add(id)
    return `## ${skill.name}\n\n${skill.body}`
  }
}

export interface LocalToolContext {
  collaboration?: (name: string, args: Record<string, unknown>) => Promise<string>
  queueDirector?: (input: DirectorInput) => Message
  queueGenerate?: (input: MiniMaxJobInput) => Message
  settings: TeamSettings
  canvasId?: string
  onMedia: (assets: MessageMedia[]) => void
  onNotice: (notice: string) => void
  vault?: BotMemory
  getAgents?: () => Agent[]
  spawn?: (tasks: unknown) => Promise<string>
  webResearch?: (args: { query: string; focus?: string }) => Promise<string>
  unlockTools?: (groups: string[]) => string
  loadSkill?: (id: string) => string
  target?: Pick<RenderTask, 'conversationId' | 'messageId' | 'agentId'>
  onRender?: (task: RenderTask) => void
  onRenderFailure?: (error: unknown, request: MiniMaxJobInput, mayRetry: boolean) => Promise<MiniMaxJobInput | undefined>
  directRenders?: Map<string, { id: string; receipt?: string }>
}

const renderReceipt = (media: MessageMedia[]) => JSON.stringify({
  status: 'completed',
  assets: media.map(({ kind, assetId }) => ({ kind, assetId })),
  note: '成品已随消息展示。用一句自然的话收尾，可点评一个画面特点。用户明确问到时再补制作参数。',
})

export async function runLocalTool(name: string, args: Record<string, unknown>, cwd: string, allowOutside: boolean, signal: AbortSignal, minimax?: LocalToolContext): Promise<string> {
  signal.throwIfAborted()
  const s = (k: string): string => (typeof args[k] === 'string' ? (args[k] as string) : '')
  const number = (key: string, initial: number, min: number, max: number) => {
    const value = args[key]
    return typeof value === 'number' && Number.isFinite(value) ? Math.max(min, Math.min(max, Math.trunc(value))) : initial
  }
  const isProtected = (file: string) => minimax?.vault?.protects(file) ?? false
  const resolveFile = (p: string) => {
    const file = resolveInside(cwd, p, allowOutside)
    if (isProtected(file)) throw new Error('受保护的配置和凭据不能通过文件工具访问。Bot 数据目录须通过专用记忆工具访问')
    return file
  }
  const webUrl = (value: string) => {
    const url = httpUrl(value)
    const port = Number(url.port || (url.protocol === 'https:' ? '443' : '80'))
    if (port === Number(process.env.PORT ?? 3320) || port === Number(process.env.PROXY_PORT ?? 3321)) {
      throw new Error('请通过专用工具访问 Bot 数据')
    }
    return url
  }
  switch (name) {
    case 'SpawnSubAgent':
      if (!minimax?.spawn) throw new Error('本轮未启用子任务')
      return minimax.spawn(args.tasks)
    case 'WebResearch':
      if (!minimax?.webResearch) throw new Error('本轮未启用联网查证')
      return minimax.webResearch({ query: s('query'), ...(s('focus') ? { focus: s('focus') } : {}) })
    case 'ReactToMessage':
    case 'ListBots':
    case 'CreateBot':
    case 'CreateGroupChat':
    case 'ManageRoutine':
    case 'MessageBot': {
      if (!minimax?.collaboration) throw new Error('团队工具需要挂载到聊天会话')
      return minimax.collaboration(name, args)
    }
    case 'MiniMaxDirector': {
      if (minimax?.queueDirector) {
        const message = minimax.queueDirector(parseDirectorInput(args))
        return JSON.stringify({ queued: true, messageId: message.id, note: '制作卡已建立。用一句自然的话告知已经发起制作，成品和进度由卡片展示。' })
      }
      if (!minimax?.target || !minimax.onRender) throw new Error('导演工具需要挂载到聊天会话')
      const task = await runMiniMaxDirector(parseDirectorInput(args), minimax.target, minimax.onRender, { settings: minimax.settings, signal })
      return task.media ? renderReceipt([task.media]) : JSON.stringify({ status: task.stage, note: task.stageLabel })
    }
    case 'LoadSkill':
      return minimax?.loadSkill?.(s('skillId')) ?? '本轮未开启 Skill。'
    case 'UnlockTools': {
      if (!Array.isArray(args.groups) || !args.groups.length) throw new Error('请指定要解锁的工具组')
      const groups = args.groups.filter((item): item is string => typeof item === 'string')
      const invalid = groups.filter((group) => group !== 'computer' && group !== 'minimax' && group !== 'team_admin')
      if (invalid.length || !groups.length) throw new Error('工具组必须是 computer、minimax 或 team_admin')
      return minimax?.unlockTools?.(groups) ?? '当前回合无需解锁工具组。'
    }
    case 'BotMemoryRead':
    case 'BotMemoryWrite': {
      const vault = minimax?.vault
      const actorId = minimax?.target?.agentId
      if (!vault || !actorId) throw new Error('当前会话无法访问 Bot 记忆库')
      const rawTarget = s('target')
      const scope = rawTarget || (name === 'BotMemoryRead' && s('query') && !s('date') ? 'search' : 'memory')
      if (name === 'BotMemoryWrite') {
        if (s('botId') && s('botId') !== actorId) throw new Error('只能写入自己的记忆')
        if (typeof args.content !== 'string') throw new Error('请输入记忆内容')
        if (args.mode !== undefined && args.mode !== 'append' && args.mode !== 'replace') throw new Error('mode 必须为 append 或 replace')
        if (args.confirmShrink !== undefined && typeof args.confirmShrink !== 'boolean') throw new Error('confirmShrink 必须为布尔值')
        if (scope === 'memory') {
          const mode = args.mode === 'replace' ? 'replace' : 'append'
          const existing = vault.read(actorId)
          if (mode === 'append') {
            const existingLines = new Set(existing.split('\n').map((line) => line.trim()).filter(Boolean))
            const additions = args.content.split('\n').map((line) => line.trimEnd()).filter((line) => line.trim() && !existingLines.has(line.trim()))
            if (!additions.length) return '已包含相同条目，无需重复写入。'
            const merged = existing.trim() ? `${existing.trimEnd()}\n${additions.join('\n')}` : additions.join('\n')
            vault.write(actorId, merged)
          } else {
            if (existing.length >= 200 && args.content.length < existing.length * 0.5 && args.confirmShrink !== true) {
              throw new Error('新内容比现有长期记忆短一半以上，请先调用 BotMemoryRead 核对全文后合并，或传 confirmShrink: true 确认精简')
            }
            vault.write(actorId, args.content)
          }
        } else if (scope === 'project') vault.writeProject(actorId, s('name'), args.content)
        else throw new Error('记忆工具可写入 memory 或 project')
        return '已保存。'
      }
      const requested = s('botId')
      const targets = minimax?.getAgents ? botMemoryTargets(minimax.getAgents(), actorId, requested) : undefined
      if (!targets && requested && requested !== actorId) throw new Error('权限不足：只能读取自己的记忆与日志')
      if (requested === 'all' && requested !== actorId && targets) {
        const offset = number('offset', 0, 0, Number.MAX_SAFE_INTEGER)
        const limit = 5
        return JSON.stringify({ bots: targets.slice(offset, offset + limit).map((agent) => vault.overview(agent)), nextOffset: offset + limit < targets.length ? offset + limit : undefined })
      }
      const id = targets?.[0]?.id ?? actorId
      if (scope === 'search') {
        const query = s('query').trim()
        if (!query) throw new Error('请提供要检索的关键词 query')
        const results = vault.search(id, query, {
          days: typeof args.days === 'number' ? args.days : undefined,
          limit: typeof args.limit === 'number' ? args.limit : undefined,
        })
        return JSON.stringify({ query, results })
      }
      if (scope === 'projects') return JSON.stringify(vault.listProjects(id))
      if (scope === 'logs') return JSON.stringify(vault.vault(id).logs)
      let content: string
      if (scope === 'memory') content = vault.read(id)
      else if (scope === 'project') content = vault.readProject(id, s('name'))
      else if (scope === 'log') {
        content = vault.readLog(id, s('date'))
        const query = s('query').trim().toLocaleLowerCase()
        if (query) content = content.split('\n').filter((line) => line.toLocaleLowerCase().includes(query)).join('\n')
      } else throw new Error('选择 search、memory、projects、project、logs 或 log')
      const offset = number('offset', 0, 0, Number.MAX_SAFE_INTEGER)
      return JSON.stringify({ content: content.slice(offset, offset + 8000), nextOffset: offset + 8000 < content.length ? offset + 8000 : undefined })
    }
    case 'ListDir': {
      const pattern = s('pattern').replace(/\\/g, '/').replace(/^\.\//, '')
      const match = pattern ? globToRegex(pattern) : undefined
      const exclude = match ? (file: string) => isProtected(file) || SKIP_DIRS.has(path.basename(file)) : isProtected
      return JSON.stringify(listDirectory(resolveFile(s('path') || '.'), number('depth', match ? 6 : 1, 1, 6),
        number('limit', 100, 1, 300), exclude, match))
    }
    case 'SystemInfo':
      return JSON.stringify(await systemInfo(cwd, signal))
    case 'OpenPath': {
      if (!s('path')) throw new Error('请输入文件路径或网址')
      const target = /^https?:\/\//i.test(s('path')) ? webUrl(s('path')).href : resolveFile(s('path'))
      return JSON.stringify(await openPath(target, cwd, signal))
    }
    case 'Clipboard': {
      const operation = s('operation')
      if (operation !== 'read' && operation !== 'write') throw new Error('剪贴板操作必须是 read 或 write')
      return JSON.stringify(await clipboard(operation, s('text'), cwd, signal))
    }
    case 'FetchUrl': {
      const method = s('method').toUpperCase() || 'GET'
      if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) throw new Error('不支持该 HTTP 方法')
      return JSON.stringify(await fetchText(webUrl(s('url')), signal, method, ['GET', 'HEAD'].includes(method) ? undefined : s('body') || undefined, webUrl))
    }
    case 'MiniMaxStatus': {
      const status = await inspectMiniMaxWorkbench({ canvasId: s('canvasId').trim() || minimax?.canvasId, settings: minimax?.settings, signal })
      if (status.error) minimax?.onNotice(status.error)
      return JSON.stringify(status)
    }
    case 'MiniMaxAssets': {
      const limit = typeof args.limit === 'number' ? args.limit : undefined
      const ids = Array.isArray(args.sendAssetIds) ? [...new Set(args.sendAssetIds.flatMap((id: unknown) =>
        typeof id === 'string' && id.trim() ? [id.trim()] : []))].slice(0, 8) : []
      if (!ids.length) return JSON.stringify(await listMiniMaxAssets(limit, minimax?.settings, signal))
      const sent: MessageMedia[] = []
      const missing: string[] = []
      for (const id of ids) {
        try {
          const asset = await getMiniMaxAsset(id, minimax?.settings, signal)
          if (asset) sent.push(asset)
          else missing.push(id)
        } catch (error) {
          signal.throwIfAborted()
          missing.push(id)
          if (error instanceof Error) minimax?.onNotice(error.message)
        }
      }
      if (sent.length) minimax?.onMedia(sent)
      const receipt = { sent: sent.map(({ assetId, kind, title }) => ({ assetId, kind, title })), missing }
      if (args.limit === undefined) return JSON.stringify(receipt)
      try {
        return JSON.stringify({ ...receipt, assets: await listMiniMaxAssets(limit, minimax?.settings, signal) })
      } catch (error) {
        signal.throwIfAborted()
        const assetsError = error instanceof Error ? error.message : '无法查询工作台素材列表'
        minimax?.onNotice(assetsError)
        return JSON.stringify({ ...receipt, assetsError })
      }
    }
    case 'MiniMaxGenerate': {
      const request = parseMiniMaxJobInput(args)
      if (minimax?.queueGenerate) {
        const message = minimax.queueGenerate(request)
        return JSON.stringify({ queued: true, messageId: message.id, note: '制作卡会在后台更新，请简短确认已安排制作。' })
      }
      const key = JSON.stringify(request)
      const render = minimax?.directRenders?.get(key) ?? { id: randomUUID() }
      if (render.receipt) return render.receipt
      minimax?.directRenders?.set(key, render)
      const startedAt = Date.now()
      const kind = ['generate_video', 'add_video_audio', 'upscale_video'].includes(request.tool) ? 'video' : 'image'
      const aspectRatio = request.aspect_ratio ?? '3:4'
      const emit = (stage: RenderTask['stage'], stageLabel: string, progress: number, extra: Partial<RenderTask> = {}) => {
        if (!minimax?.onRender || !minimax.target) return
        minimax.onRender({
          id: render.id, conversationId: minimax.target.conversationId, messageId: minimax.target.messageId, agentId: minimax.target.agentId,
          kind, aspectRatio, prompt: request.prompt, stage, stageLabel, progress, startedAt, updatedAt: Date.now(), ...extra,
        })
      }
      emit('queued', '正在连接工作台', 0)
      const submit = (input: MiniMaxJobInput) => submitAndWaitMiniMaxJob({ ...input, settings: minimax?.settings, signal, onPoll: (job) => {
        const pct = typeof job.progress === 'number' ? Math.round(job.progress) : 0
        emit(kind === 'video' ? 'generating_480p' : 'generating_image', kind === 'video' ? '视频生成中' : '生成中', Math.max(1, Math.min(99, pct)))
      } })
      let result: Awaited<ReturnType<typeof submitAndWaitMiniMaxJob>>
      try {
        try { result = await submit(request) }
        catch (error) {
          if (signal.aborted) throw error
          emit('queued', '正在检查制作', 0)
          const repaired = await minimax?.onRenderFailure?.(error, request, true)
          if (!repaired) throw error
          emit('queued', '正在重新提交', 0)
          try { result = await submit(repaired) }
          catch (retryError) {
            if (!signal.aborted) await minimax?.onRenderFailure?.(retryError, repaired, false)
            throw retryError
          }
        }
      } catch (error) {
        const missingSource = error instanceof MiniMaxError && (error.code === 'SOURCE_ASSET_REQUIRED' || /INVALID_ARGUMENT:\s*asset_id/u.test(error.message))
        const note = signal.aborted ? '已停止等待' : missingSource ? '原图素材缺失或无效' :
          error instanceof MiniMaxError && error.status < 500 ? '工作台拒绝接单' : '接单状态未知'
        if (!signal.aborted) console.warn('[minimax-generate] 提交未确认', error)
        emit('failed', '未完成', 100, { error: note })
        const receipt = JSON.stringify({ status: missingSource ? 'failed' : 'unconfirmed', note })
        render.receipt = receipt
        return receipt
      }
      if (result.media?.length) {
        minimax?.onMedia(result.media)
        const partial = !!(result.error || result.timedOut)
        emit('completed', partial ? '部分完成' : '渲染完成', 100, { media: result.media[0] })
        if (partial && !signal.aborted) await minimax?.onRenderFailure?.(
          new MiniMaxError('只收到部分制作成品', 502, 'RENDER_PARTIAL'), request, false)
        render.receipt = renderReceipt(result.media)
        return render.receipt
      }
      const failed = /^(failed|error|cancelled|canceled|persistence_error)$/i.test(result.status)
      const note = failed ? '工作台制作失败' : '等待工作台结果超时'
      if (result.error && !signal.aborted) console.warn('[minimax-generate] 未收到成品', result.jobId, result.error)
      if (!signal.aborted) await minimax?.onRenderFailure?.(
        new MiniMaxError(note, 502, failed ? 'RENDER_JOB_FAILED' : 'RENDER_TRACKING_TIMEOUT'), request, false)
      emit('failed', failed ? '制作未完成' : '未收到成品', 100, { error: note })
      const receipt = JSON.stringify({ status: failed ? 'failed' : 'unconfirmed', note })
      if (!failed) render.receipt = receipt
      return receipt
    }
    case 'read_file': {
      const abs = resolveFile(s('path'))
      if (!existsSync(abs)) return `Error: file not found: ${s('path')}`
      if (statSync(abs).size > 2_000_000) return 'Error: file exceeds 2,000,000 bytes. Use a narrower search or extract a section first.'
      const lines = readFileSync(abs, 'utf8').split('\n')
      const offset = typeof args.offset === 'number' ? Math.max(0, args.offset) : 0
      const slice = lines.slice(offset, offset + 400)
      const more = lines.length > offset + 400 ? `\n… ${lines.length - offset - 400} more lines (use offset=${offset + 400})` : ''
      return slice.map((l, i) => `${offset + i + 1}\t${l}`).join('\n') + more
    }
    case 'list_files': {
      const re = globToRegex(s('pattern').replace(/\\/g, '/').replace(/^\.\//, ''))
      const out: string[] = []
      walk(resolveFile('.'), 5000, (_abs, rel) => {
        if (re.test(rel)) {
          out.push(rel)
          return true
        }
        return false
      }, isProtected)
      return out.length > 0 ? out.slice(0, 300).join('\n') : 'No files matched.'
    }
    case 'search_files': {
      let re: RegExp
      try {
        re = new RegExp(s('pattern'), 'i')
      } catch (err) {
        return `Error: invalid regex: ${err instanceof Error ? err.message : String(err)}`
      }
      const root = resolveFile(s('path') || '.')
      const out: string[] = []
      const scan = (abs: string, rel: string): boolean => {
        let st
        try {
          st = statSync(abs)
        } catch {
          return false
        }
        if (st.size > 1_500_000) return false
        let content: string
        try {
          content = readFileSync(abs, 'utf8')
        } catch {
          return false
        }
        if (content.includes('\0')) return false
        const lines = content.split('\n')
        let hit = false
        for (let i = 0; i < lines.length && out.length < 200; i++) {
          const line = lines[i] ?? ''
          if (re.test(line)) {
            out.push(`${rel}:${i + 1}: ${line.trim().slice(0, 200)}`)
            hit = true
          }
        }
        return hit
      }
      if (existsSync(root) && statSync(root).isFile()) scan(root, path.relative(cwd, root))
      else walk(root, 4000, scan, isProtected)
      return out.length > 0 ? out.join('\n') : 'No matches.'
    }
    case 'run_command': {
      const folder = resolveFile(s('cwd') || '.')
        return JSON.stringify(await runShell(s('command'), folder, signal, number('timeoutSeconds', 20, 1, 180) * 1000))
    }
    case 'write_file': {
      const abs = resolveFile(s('path'))
      mkdirSync(path.dirname(abs), { recursive: true })
      writeFileSync(abs, s('content'), 'utf8')
      return `Wrote ${s('path')} (${s('content').length} chars).`
    }
    case 'edit_file': {
      const abs = resolveFile(s('path'))
      if (!existsSync(abs)) return `Error: file not found: ${s('path')}`
      const content = readFileSync(abs, 'utf8')
      const first = content.indexOf(s('old_text'))
      if (first === -1) return 'Error: old_text not found in the file.'
      if (content.indexOf(s('old_text'), first + 1) !== -1) return 'Error: old_text occurs more than once; include more context.'
      writeFileSync(abs, content.slice(0, first) + s('new_text') + content.slice(first + s('old_text').length), 'utf8')
      return `Edited ${s('path')}.`
    }
    case 'fetch_url': {
      const { body, status, finalUrl, contentType } = await fetchText(webUrl(s('url')), signal, 'GET', undefined, webUrl)
      const cleaned = typeof contentType === 'string' && /\btext\/html\b/i.test(contentType) ? body : extractReadableHtml(body)
      return `HTTP ${status}${finalUrl ? ` (${finalUrl})` : ''}\n${cleaned}`
    }
    default:
      return `Error: unknown tool ${name}`
  }
}
