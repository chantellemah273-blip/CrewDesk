import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { Agent, BotVault, Message } from '../shared/types.js'

export function botMemoryTargets(agents: Agent[], actorId: string, requested?: string): Agent[] {
  const actor = agents.find((agent) => agent.id === actorId)
  if (!actor || (requested && requested !== actorId && !actor.isPrimary)) throw new Error('权限不足：普通 Bot 只能读取自己的记忆与日志')
  if (!requested || requested === actorId) return [actor]
  if (requested === 'all') return agents
  const target = agents.find((agent) => agent.id === requested)
  if (!target) throw new Error('找不到指定 Bot')
  return [target]
}

function safeName(name: string): string {
  if (!/^[\p{L}\p{N}_-][\p{L}\p{N}_ -]{0,79}$/u.test(name) || name.endsWith(' ') ||
      /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(name)) throw new Error('名称须为 1–80 个字母、数字、空格、下划线或连字符')
  return name
}

function guard(file: string): string {
  const info = lstatSync(file, { throwIfNoEntry: false })
  if (info?.isSymbolicLink()) throw new Error('Bot 记忆库不支持符号链接')
  return file
}

function read(file: string): string {
  return existsSync(guard(file)) ? readFileSync(file, 'utf8') : ''
}

export const MAX_CORE_MEMORY_CHARS = 1200
const MAX_PROJECT_MEMORY_CHARS = 50_000

export function clipMemoryByLines(text: string, maxChars: number): string {
  const trimmed = text.trim()
  if (trimmed.length <= maxChars) return trimmed
  const lines = trimmed.split('\n')
  const kept: string[] = []
  let total = 0
  for (const line of lines) {
    const next = total ? total + 1 + line.length : line.length
    if (next > maxChars) break
    kept.push(line)
    total = next
  }
  return kept.length ? kept.join('\n') : trimmed.slice(0, maxChars)
}

export function clipMemoryHeadAndTail(text: string, maxChars: number): string {
  const trimmed = text.trim()
  if (trimmed.length <= maxChars) return trimmed
  const half = Math.max(40, Math.floor((maxChars - 3) / 2))
  const head = clipMemoryByLines(trimmed, half)
  const lines = trimmed.split('\n')
  const tailLines: string[] = []
  let tailTotal = 0
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!
    const next = tailTotal ? tailTotal + 1 + line.length : line.length
    if (next > half) break
    tailLines.unshift(line)
    tailTotal = next
  }
  const tail = tailLines.length ? tailLines.join('\n') : trimmed.slice(-half)
  if (head.length + tail.length >= trimmed.length) return trimmed.slice(0, maxChars)
  return `${head}\n…\n${tail}`.slice(0, maxChars)
}

function extractSearchTerms(query: string): { phrase: string; words: string[]; bigrams: string[] } {
  const phrase = query.trim().toLowerCase().replace(/\s+/gu, ' ')
  const words = [...new Set(phrase.split(' ').filter(Boolean))].slice(0, 6)
  const bigrams: string[] = []
  for (const run of phrase.match(/[\p{Script=Han}]{2,}/gu) ?? []) {
    if (run.length === 2) bigrams.push(run)
    else for (let i = 0; i < run.length - 1 && bigrams.length < 16; i++) bigrams.push(run.slice(i, i + 2))
  }
  return { phrase, words, bigrams: [...new Set(bigrams)] }
}

function save(file: string, content: string, maxChars = MAX_PROJECT_MEMORY_CHARS): void {
  guard(file)
  if (content.length > maxChars) throw new Error(`记忆文件最多 ${maxChars} 字`)
  const tmp = `${file}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, content, { encoding: 'utf8', flag: 'wx' })
    renameSync(tmp, file)
  } finally {
    rmSync(tmp, { force: true })
  }
}

function markdownNames(dir: string): string[] {
  return readdirSync(guard(dir), { withFileTypes: true }).filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => entry.name.slice(0, -3)).sort()
}

export class BotMemory {
  constructor(private readonly dataDir: string, private readonly privatePaths: readonly string[] = []) {}

  private directory(id: string): string {
    return guard(path.join(guard(path.join(this.dataDir, 'bots')), safeName(id)))
  }

  ensure(id: string): void {
    const directory = this.directory(id)
    mkdirSync(guard(path.join(directory, 'projects')), { recursive: true })
    mkdirSync(guard(path.join(directory, 'logs')), { recursive: true })
    const file = guard(path.join(directory, 'memory.md'))
    if (!existsSync(file)) {
      const legacy = read(this.legacyFile(id))
      save(file, legacy)
    }
  }

  initialize(id: string, content: string): void {
    const file = path.join(this.directory(id), 'memory.md')
    const exists = existsSync(guard(file)) || existsSync(this.legacyFile(id))
    this.ensure(id)
    if (!exists) this.write(id, content)
  }

  protects(file: string): boolean {
    const inside = (root: string, candidate: string) => {
      const relative = path.relative(root, candidate)
      return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
    }
    let existing = path.resolve(file)
    while (!existsSync(existing) && path.dirname(existing) !== existing) existing = path.dirname(existing)
    const resolved = realpathSync(existing)
    const sensitive = (candidate: string) => candidate.split(path.sep).some((name) => name.toLowerCase() === '.git') ||
      /^(?:\.env(?:\.|$)|\.npmrc$|id_(?:rsa|ed25519)$)|\.(?:pem|key|pfx|p12)$/i.test(path.basename(candidate))
    if (sensitive(file) || sensitive(resolved)) return true
    const roots = [path.resolve(this.dataDir), realpathSync(this.dataDir), ...this.privatePaths]
    return roots.some((root) => inside(root, file) || inside(root, resolved))
  }

  read(id: string): string {
    return read(path.join(this.directory(id), 'memory.md'))
  }

  write(id: string, content: string): void {
    save(path.join(this.directory(id), 'memory.md'), content, MAX_CORE_MEMORY_CHARS)
  }

  clear(id: string): void {
    this.write(id, '')
  }

  private projectFile(id: string, name: string): string {
    return path.join(guard(path.join(this.directory(id), 'projects')), `${safeName(name)}.md`)
  }

  readProject(id: string, name: string): string {
    return read(this.projectFile(id, name))
  }

  writeProject(id: string, name: string, content: string): void {
    save(this.projectFile(id, name), content, MAX_PROJECT_MEMORY_CHARS)
  }

  recordCanvasLink(id: string, title: string, canvasId: string): void {
    this.ensure(id)
    const indexName = '_canvases'
    const current = this.readProject(id, indexName)
    const now = new Date()
    const date = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-')
    const cleanTitle = title.replace(/[\r\n|]+/g, ' ').trim().slice(0, 60) || canvasId
    const entry = `- ${date} | ${cleanTitle} | canvasId: ${canvasId}`
    const existing = current
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('- ') && !line.includes(`canvasId: ${canvasId}`))
    const lines = [entry, ...existing].slice(0, 20)
    this.writeProject(id, indexName, `# 最近画布索引\n\n${lines.join('\n')}\n`)
  }

  listProjects(id: string): string[] {
    return markdownNames(path.join(this.directory(id), 'projects'))
  }

  private logFile(id: string, date: string): string {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('日志日期格式为 YYYY-MM-DD')
    return guard(path.join(guard(path.join(this.directory(id), 'logs')), `${date}.md`))
  }

  readLog(id: string, date: string): string {
    return read(this.logFile(id, date))
  }

  vault(id: string): Omit<BotVault, 'contextMessages' | 'contextTokens'> {
    const directory = this.directory(id)
    return { path: directory, memory: this.read(id), projects: this.listProjects(id), logs: markdownNames(path.join(directory, 'logs')).reverse() }
  }

  overview(agent: Agent) {
    const vault = this.vault(agent.id)
    const projects = [...vault.projects].sort((a, b) => (a === '_canvases' ? 1 : b === '_canvases' ? -1 : a.localeCompare(b)))
    return {
      id: agent.id, name: agent.name, memory: vault.memory.slice(0, 260),
      projects: projects.slice(0, 4).map((name) => ({ name, excerpt: this.readProject(agent.id, name).slice(0, 100) })),
      logs: vault.logs.slice(0, 3).map((date) => ({ date, excerpt: this.readLog(agent.id, date).slice(-150) })),
    }
  }

  search(id: string, query: string, opts?: { days?: number; limit?: number }): { source: string; date?: string; excerpt: string }[] {
    const { phrase, words, bigrams } = extractSearchTerms(query)
    if (!words.length && !bigrams.length) return []
    const limit = Math.max(1, Math.min(12, opts?.limit ?? 6))
    const days = Math.max(1, Math.min(60, opts?.days ?? 14))
    const minBigrams = bigrams.length ? Math.max(1, Math.ceil(bigrams.length / 2)) : 0
    const candidates: { source: string; date?: string; excerpt: string; score: number; priority: number; order: number }[] = []
    const scoreText = (source: string, priority: number, order: number, raw: string, date?: string) => {
      const blocks = date
        ? raw.split(/\n(?=## )/u).map((block) => block.trim()).filter(Boolean)
        : raw.split(/\n{2,}/u).map((block) => block.trim()).filter(Boolean)
      for (const block of blocks) {
        const lower = block.toLowerCase()
        const phraseHit = phrase.length >= 2 && lower.includes(phrase) ? 5 : 0
        const wordHits = words.filter((token) => lower.includes(token)).length
        const bigramHits = bigrams.filter((bg) => lower.includes(bg)).length
        if (!phraseHit && wordHits === 0 && bigramHits < minBigrams) continue
        const score = phraseHit + wordHits * 3 + bigramHits
        candidates.push({ source, ...(date ? { date } : {}), excerpt: block.slice(0, 600), score, priority, order })
      }
    }
    const core = this.read(id)
    if (core) scoreText('memory.md', 3, Number.MAX_SAFE_INTEGER, core)
    for (const name of this.listProjects(id)) {
      const text = this.readProject(id, name)
      if (text) scoreText(`projects/${name}.md`, name === '_canvases' ? 1 : 2, Number.MAX_SAFE_INTEGER - 1, text)
    }
    const logs = this.vault(id).logs.slice(0, days)
    logs.forEach((date, idx) => {
      const text = this.readLog(id, date)
      if (text) scoreText(`logs/${date}.md`, 1, logs.length - idx, text, date)
    })
    return candidates
      .sort((a, b) => b.score - a.score || b.priority - a.priority || b.order - a.order)
      .slice(0, limit)
      .map(({ source, date, excerpt }) => ({ source, ...(date ? { date } : {}), excerpt }))
  }

  record(id: string, conversationName: string, reply: Message, incoming?: Message): void {
    if (reply.ephemeral) return
    if (reply.status === 'error' && !reply.renderTasks?.length) return
    const hasPayload = !!(incoming?.attachments?.length || reply.attachments?.length || reply.media?.length ||
      reply.citations?.length || reply.renderTasks?.length)
    const replyTrimmed = reply.text.trim()
    const incomingTrimmed = incoming?.text.trim() ?? ''
    if (!hasPayload && incomingTrimmed.length <= 10 && replyTrimmed.length <= 20 &&
        /^(?:收到|好的|好|嗯|行|谢谢(?:你|啦)?|ok(?:ay)?|在吗|哈+)[\p{P}\s]*$/iu.test(replyTrimmed)) return
    const clip = (value: string, max: number) => value.length > max ? `${value.slice(0, max)}…` : value
    const now = new Date()
    const date = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-')
    const render = (reply.renderTasks ?? []).map((task) => `- MiniMaxH3 ${task.kind} ${task.aspectRatio} · ${task.stageLabel} · ${task.media?.assetId ?? task.error ?? task.id}`)
    const files = [...(incoming?.attachments ?? []), ...(reply.attachments ?? [])].map((file) => `- 附件 ${file.path}`)
    const cites = (reply.citations ?? []).slice(0, 5).map((cite) => `- 来源：${cite.title} (${cite.url})`)
    const section = [
      `## ${now.toLocaleTimeString()} · ${conversationName.replace(/[\r\n]/g, ' ')} · ${reply.id}`,
      incoming ? `### ${incoming.authorId}\n\n${clip(incoming.text, 300)}` : '',
      `### ${id}\n\n${clip(reply.text, 600)}`,
      [...render, ...files, ...cites].join('\n'),
    ].filter(Boolean).join('\n\n')
    appendFileSync(this.logFile(id, date), `${section}\n\n`, 'utf8')
  }

  private legacyFile(id: string): string {
    return guard(path.join(this.dataDir, 'memory', `${safeName(id)}.md`))
  }

  delete(id: string): void {
    rmSync(this.directory(id), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
    rmSync(this.legacyFile(id), { force: true })
  }
}
